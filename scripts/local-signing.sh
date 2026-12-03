#!/bin/sh
# Creates a stable local code-signing identity.
#
# macOS identifies a signed app by its designated requirement. An ad-hoc
# signature hashes the whole build, so every rebuild looks like a brand new
# app: TCC forgets the permissions and Keychain asks again. A self-signed
# certificate keeps the requirement stable ("certificate leaf"), so one
# authorization survives all later rebuilds.
#
# Safe to run repeatedly. The private key never leaves the keychain.
set -eu

NAME="${1:-Prompt Tab Local Signing}"
KEYCHAIN="$HOME/Library/Keychains/prompttab-signing.keychain-db"
SUPPORT="$HOME/Library/Application Support/PromptTab/signing"
CERT="$SUPPORT/cert.pem"
PASSWORD_FILE="$SUPPORT/keychain-password"

identity() {
    security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(.*\)"/\1/p' | grep -Fx "$NAME" | head -n 1
}

if [ -n "$(identity)" ]; then
    printf '%s\n' "Signing identity ready: $NAME"
    exit 0
fi

mkdir -p "$SUPPORT"
chmod 700 "$SUPPORT"
if [ ! -s "$PASSWORD_FILE" ]; then
    (umask 077; dd if=/dev/urandom bs=64 count=1 2>/dev/null | od -An -tx1 | tr -d ' \n' > "$PASSWORD_FILE")
fi
chmod 600 "$PASSWORD_FILE"
PASSWORD=$(cat "$PASSWORD_FILE")
[ -n "$PASSWORD" ] || { printf '%s\n' "Could not create a keychain password." >&2; exit 1; }

if [ ! -f "$KEYCHAIN" ]; then
    security create-keychain -p "$PASSWORD" "$KEYCHAIN"
    # No idle lock: the keychain must be usable by codesign during a build.
    security set-keychain-settings -l "$KEYCHAIN"
fi
security unlock-keychain -p "$PASSWORD" "$KEYCHAIN"

if ! security find-certificate -c "$NAME" "$KEYCHAIN" >/dev/null 2>&1; then
    tmp=$(mktemp -d "$SUPPORT/.new.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    # OpenSSL 4 writes PKCS#12 with AES-256 by default and macOS refuses it
    # ("MAC verification failed"), so ask for the legacy encoding explicitly.
    openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
        -keyout "$tmp/key.pem" -out "$tmp/cert.pem" \
        -subj "/CN=$NAME" \
        -addext "extendedKeyUsage=codeSigning" \
        -addext "basicConstraints=critical,CA:false" \
        -addext "keyUsage=critical,digitalSignature" >/dev/null 2>&1
    openssl pkcs12 -export -legacy -macalg sha1 \
        -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -out "$tmp/identity.p12" \
        -passout "pass:$PASSWORD" >/dev/null 2>&1
    security import "$tmp/identity.p12" -k "$KEYCHAIN" -P "$PASSWORD" \
        -T /usr/bin/codesign -A >/dev/null
    cp "$tmp/cert.pem" "$CERT"
    printf '%s\n' "Created certificate: $NAME"
fi

# Without this codesign reports "no identity found" even though the item exists.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PASSWORD" "$KEYCHAIN" >/dev/null 2>&1 || true

# Append to the search list instead of replacing it.
found=0
set -- "$KEYCHAIN"
while IFS= read -r line; do
    line=$(printf '%s' "$line" | sed 's/^[[:space:]]*//; s/"//g')
    [ -n "$line" ] || continue
    if [ "$line" = "$KEYCHAIN" ]; then found=1; fi
    set -- "$@" "$line"
done <<LIST
$(security list-keychains -d user)
LIST
if [ "$found" -eq 0 ]; then
    security list-keychains -d user -s "$@"
fi

if ! security verify-cert -p codeSign -c "$CERT" >/dev/null 2>&1; then
    security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$CERT"
fi

if [ -z "$(identity)" ]; then
    printf '%s\n' "Certificate imported but not trusted for code signing. Run 'security verify-cert -p codeSign -c \"$CERT\"' to inspect." >&2
    exit 1
fi
printf '%s\n' "Signing identity ready: $NAME"
