// Analytics Engine has no self-hosted equivalent. Rollups are never the system of record, so this
// adapter accepts the data points and discards them.
export default {
  fetch(): Response {
    return new Response(null, { status: 204 });
  },
};
