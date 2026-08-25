export { ChatThreadState } from "../../../src/coordination/chat-thread-state";

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;
