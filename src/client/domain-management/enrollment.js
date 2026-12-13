// Provider writes and resolver observations are deliberately separate evidence.
export async function refreshEnrollmentAuthorization({
  domain,
  publication,
  request,
  signal,
  isCurrent,
  onDetail,
  wait = abortableWait,
}) {
  if (!["published", "already-published"].includes(publication?.status)) return;
  for (const delay of [0, 1000, 3000]) {
    if (signal.aborted || !isCurrent()) return;
    if (delay) await wait(delay, signal);
    if (signal.aborted || !isCurrent()) return;
    await request(`/api/v1/domains/${encodeURIComponent(domain)}/verify`, {
      method: "POST",
      signal,
    });
    if (signal.aborted || !isCurrent()) return;
    const data = await request(`/api/v1/domains/${encodeURIComponent(domain)}`, { signal });
    if (signal.aborted || !isCurrent()) return;
    if (data?.domain?.domain !== domain)
      throw new Error("The refreshed domain response was invalid.");
    onDetail(data.domain);
    if (data.domain.health?.externalAuthorization?.status === "published") return;
  }
}
function abortableWait(delay, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new Error("Authorization refresh cancelled."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve(undefined);
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
