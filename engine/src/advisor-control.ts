/**
 * User-control intent used by the local advisor boundary.
 *
 * `不要` is intentionally kept as a broad control signal for compatibility,
 * except when it is immediately used to release the user from an old design
 * or implementation constraint.  That phrase changes how to think about the
 * task; it does not pause, authorize, or otherwise expand what may be done.
 */

// Keep this list narrow.  The release exception is only for an old
// *design/thinking/implementation* object with an explicit limiting verb.
// Do not use a free-running `[^…]` span here: it could turn “old permission,
// security, budget, or execution limits” into an apparent release of control.
const oldDesign = "(?:原(?:本|有)?(?:的)?(?:方案|设计|思路|实现)|旧(?:的)?(?:方案|设计|思路|实现)|(?:之前|此前|先前|过去|既有)(?:的)?(?:方案|设计|思路|实现))";
const releaseConstraint = new RegExp(
  String.raw`^\s*(?:原\s*)?(?:不要|别)\s*(?:再\s*)?(?:(?:受(?:到)?|被)\s*(?:${oldDesign}|原本这些)\s*(?:约束|限制|束缚|绑住|绑定)|(?:拘泥于|受制于|局限于|困在)\s*${oldDesign})`,
  "u",
);

// The optional action after `不要` is deliberate: the existing advisor treats
// a bare `不要` as a stop.  The helper below filters only the release-of-old-
// constraint occurrence instead of deleting `不要` globally.
const focusControlPattern = /(?:只讨论|仅讨论|不执行|不选择(?=[。！？!?；;\n]|$)|(?<!要)不要(?:发布|部署|改|保存|覆盖)?|先别|不用(?:测|测试|比较|对比)|暂停|停止|不发布|不部署)/gu;
const holdControlPattern = /(?:只讨论|仅讨论|不执行|不选择(?=[。！？!?；;\n]|$)|(?<!要)不要(?:发布|部署|改|保存|覆盖)?|先别|不用(?:测|测试|比较|对比)|暂停|停止|等待|等候|授权|权限|不发布|不部署)/gu;

function hasControl(pattern: RegExp, text: string) {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    // A match beginning at `不要` is not a stop when the same clause says to
    // break free of an old design/implementation constraint.  Keep scanning:
    // “不要受旧方案限制，但不要修改代码” must still stop on the latter.
    if (!releaseConstraint.test(text.slice(index))) return true;
  }
  pattern.lastIndex = 0;
  return false;
}

export function hasFocusUserControl(text: string) {
  return hasControl(focusControlPattern, text);
}

export function hasHoldFocusControl(text: string) {
  return hasControl(holdControlPattern, text);
}

/**
 * Used by action extraction as a second guard.  It prevents a release phrase
 * from becoming the user's executable action while leaving later controls in
 * the same sentence visible to `hasFocusUserControl`.
 */
export function isConstraintReleaseIntent(text: string) {
  return releaseConstraint.test(text.trim());
}
