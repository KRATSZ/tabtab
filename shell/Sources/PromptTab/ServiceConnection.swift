import Foundation

enum ConnectionResult: Equatable {
    case success(Int)
    case failed(String, Int?)

    var message: String {
        switch self {
        case .success: return "Connected in %@ ms."
        case .failed(let message, _): return message
        }
    }
}

enum ServiceConnection {
    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
        ) { completionHandler(nil) }
    }

    static func test(_ fields: ServiceFields, key: String) async -> ConnectionResult {
        guard let url = fields.endpoint else { return .failed(SettingsFailure.invalidAddress.message, nil) }
        guard !key.trimmed.isEmpty else { return .failed("Enter an API key to test the connection.", nil) }
        let model = fields.brief.trimmed.isEmpty ? "gpt-4o-mini" : fields.brief.trimmed
        let continuation = fields.continuation.trimmed.isEmpty ? "gpt-4o-mini" : fields.continuation.trimmed
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 10
        config.urlCredentialStorage = nil
        config.httpShouldSetCookies = false
        let session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        let start = DispatchTime.now().uptimeNanoseconds
        func elapsed() -> Int { Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000) }
        do {
            for (name, brief) in [(model, true), (continuation, false)] {
                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue("Bearer " + key.trimmed, forHTTPHeaderField: "Authorization")
                var payload: [String: Any] = [
                    "model": name, "stream": !brief, "max_tokens": 32,
                    "messages": [["role": "user", "content": brief ? "Return a JSON object with ok set to true." : "Reply with OK."]],
                ]
                if brief { payload["response_format"] = ["type": "json_object"] }
                if url.host?.lowercased() == "api.deepseek.com" { payload["thinking"] = ["type": "disabled"] }
                request.httpBody = try JSONSerialization.data(withJSONObject: payload)
                let (data, response) = try await session.data(for: request)
                guard let status = (response as? HTTPURLResponse)?.statusCode else {
                    return .failed("The service sent an unexpected reply. Check the address and models.", elapsed())
                }
                if let issue = failure(status, brief: brief) { return .failed(issue, elapsed()) }
                guard valid(data, brief: brief) else {
                    return .failed(brief ? "The brief model didn’t return JSON. Check the brief model in AI Service."
                        : "The continuation model didn’t stream text. Check the continuation model in AI Service.", elapsed())
                }
            }
            return .success(elapsed())
        } catch let error as URLError where error.code == .timedOut {
            return .failed("The service took too long to reply. Try again.", elapsed())
        } catch {
            return .failed("Couldn’t reach the AI service. Check the address and your network, then try again.", elapsed())
        }
    }

    private static func failure(_ status: Int, brief: Bool) -> String? {
        switch status {
        case 200..<300: return nil
        case 401, 403: return "The AI service rejected the key. Check your API key in Settings → AI Service."
        case 402: return "The AI service requires credits. Check your balance with the provider."
        case 404: return "The service address or model was not found. Check both in AI Service."
        case 429: return "The AI service is limiting requests. Check your quota or try again shortly."
        case 500..<600: return "The AI service is temporarily unavailable. Try again shortly."
        case 400, 422:
            return brief ? "The service rejected the brief model. Check that it supports JSON output."
                : "The service rejected the continuation model. Check that it supports streaming."
        default: return "The service sent an unexpected reply. Check the address and models."
        }
    }

    private static func valid(_ data: Data, brief: Bool) -> Bool {
        func text(_ chunk: Data, field: String) -> String? {
            let json = (try? JSONSerialization.jsonObject(with: chunk)) as? [String: Any]
            let choices = json?["choices"] as? [[String: Any]]
            return (choices?.first?[field] as? [String: Any])?["content"] as? String
        }

        if brief {
            guard let content = text(data, field: "message") else { return false }
            return (try? JSONSerialization.jsonObject(with: Data(content.utf8))) is [String: Any]
        }
        return String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline).contains { line in
            guard line.hasPrefix("data:") else { return false }
            let content = text(Data(line.dropFirst(5).utf8), field: "delta")
            return content?.trimmed.isEmpty == false
        }
    }
}
