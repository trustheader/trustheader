export { InboundAdmissionState } from "../../src/ingest/inbound/admission-state";

export default {
  fetch(): Response {
    return new Response("test worker");
  },
};
