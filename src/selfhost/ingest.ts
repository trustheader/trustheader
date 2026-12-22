// The ingest Worker with an HTTP intake. Email events do not exist on self-hosted workerd.
import {
  createIngestHandler,
  InboundAdmissionState,
  InboundExtractionCounterState,
  PreQueueDurableInbox,
} from "../workers/ingest";
import { handleIntake, type IntakeEnvironment } from "./intake";

export { InboundAdmissionState, InboundExtractionCounterState, PreQueueDurableInbox };

const handler = createIngestHandler();

type Environment = Parameters<typeof handler.email>[1] & IntakeEnvironment;

export default {
  fetch(request: Request, env: Environment, context: ExecutionContext): Promise<Response> {
    return handleIntake(request, env, (message) =>
      handler.email(message, env, { waitUntil: context.waitUntil.bind(context) }),
    );
  },
};
