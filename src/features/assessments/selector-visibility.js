// Visibility is evidence-based; catalogue membership alone is not a signing claim.
export function isSelectorVisible(selector) {
  return (
    selector.discoverySources.includes("report-observed") ||
    selector.discoverySources.includes("operator") ||
    ["present", "ambiguous", "invalid", "revoked", "weak", "pass", "critical", "testing"].includes(
      selector.dnsState,
    ) ||
    selector.snapshotEvidence?.firstObservedAt != null
  );
}

export function partitionDkimKeys(keys, selectors) {
  const bySelector = new Map(selectors.map((selector) => [selector.selector, selector]));
  const visible = keys.filter(
    (key) =>
      key.state === "present" ||
      key.state === "ambiguous" ||
      key.firstObservedAt != null ||
      (bySelector.has(key.selector) && isSelectorVisible(bySelector.get(key.selector))),
  );
  return { keys: visible, hiddenCount: keys.length - visible.length };
}
