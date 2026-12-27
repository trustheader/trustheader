import { describe, expect, it } from "vitest";
import {
  CAPABILITIES,
  handleIntake,
  type IntakeMessage,
  MAX_INTAKE_BYTES,
  topLevelHeaders,
} from "../../src/selfhost/intake";

const env = { INTAKE_TOKEN: "synthetic-intake-token" };
const route = "http://intake/intake?from=a%40example.org&to=b%40reports.example.net";
const post = (body: BodyInit, headers: Record<string, string> = {}, url = route) =>
  new Request(url, {
    method: "POST",
    headers: { authorization: "Bearer synthetic-intake-token", ...headers },
    body,
  });

function recorder(act: (message: IntakeMessage) => void = () => {}) {
  const messages: IntakeMessage[] = [];
  return {
    messages,
    deliver: async (message: IntakeMessage) => {
      messages.push(message);
      act(message);
    },
  };
}

describe("self-hosted intake", () => {
  it("hands the raw message and envelope to the ingest handler", async () => {
    const { messages, deliver } = recorder();
    const raw = "Message-ID: <one@example.org>\r\n\r\nbody";
    const response = await handleIntake(post(raw), env, deliver);

    expect(response.status).toBe(202);
    const [message] = messages;
    expect(message?.from).toBe("a@example.org");
    expect(message?.to).toBe("b@reports.example.net");
    expect(message?.rawSize).toBe(raw.length);
    expect(message?.headers.get("message-id")).toBe("<one@example.org>");
    expect(await new Response(message?.raw).text()).toBe(raw);
  });

  it.each<[string, Record<string, string>]>([
    ["no token", {}],
    ["a wrong token", { authorization: "Bearer wrong" }],
  ])("refuses %s without delivering", async (_label, headers) => {
    const { messages, deliver } = recorder();
    const request = new Request(route, { method: "POST", headers, body: "x" });

    expect((await handleIntake(request, env, deliver)).status).toBe(401);
    expect(messages).toHaveLength(0);
  });

  it("is unavailable when no token is configured", async () => {
    const { deliver } = recorder();
    expect((await handleIntake(post("x"), {}, deliver)).status).toBe(503);
  });

  it("stops reading a body that passes the limit, whatever length it declared", async () => {
    const { messages, deliver } = recorder();
    const oversized = new Uint8Array(MAX_INTAKE_BYTES + 1);

    expect((await handleIntake(post(oversized), env, deliver)).status).toBe(413);
    const declared = post("x", { "content-length": String(MAX_INTAKE_BYTES + 1) });
    expect((await handleIntake(declared, env, deliver)).status).toBe(413);
    expect(messages).toHaveLength(0);
  });

  it("answers a broken upload as a bad request without delivering", async () => {
    const { messages, deliver } = recorder();
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("Message-ID: <one@example.org>"));
      },
      pull(controller) {
        controller.error(new Error("synthetic connection loss"));
      },
    });
    const request = new Request(route, {
      method: "POST",
      headers: { authorization: "Bearer synthetic-intake-token" },
      body: broken,
      duplex: "half",
    } as RequestInit);

    expect((await handleIntake(request, env, deliver)).status).toBe(400);
    expect(messages).toHaveLength(0);
    expect(request.body?.locked).toBe(false);
  });

  it("reports a rejection and a handler failure as neither accepted", async () => {
    const rejected = recorder((message) => message.setReject("report recipient is not active"));
    const refusal = await handleIntake(post("x"), env, rejected.deliver);
    expect(refusal.status).toBe(422);

    const failed = await handleIntake(post("x"), env, () => Promise.reject(new Error("synthetic")));
    expect(failed.status).toBe(503);
  });

  it("lists generic OIDC as available and absent features as unavailable", async () => {
    const request = new Request("http://intake/capabilities", {
      headers: { authorization: "Bearer synthetic-intake-token" },
    });
    const response = await handleIntake(request, env, recorder().deliver);

    expect(await response.json()).toEqual(CAPABILITIES);
    expect(CAPABILITIES.generic_oidc).toBe("available");
    const unavailableEntries = Object.entries(CAPABILITIES).filter(
      ([name]) => name !== "generic_oidc",
    );
    expect(new Set(unavailableEntries.map(([, state]) => state))).toEqual(new Set(["unavailable"]));
  });

  it("unfolds headers, skips hostile ones and stops at the first blank line", () => {
    const headers = topLevelHeaders(
      new TextEncoder().encode(
        "Content-Type: multipart/report;\r\n report-type=x\r\nbad name: y\r\nX: \u{2603}\r\n\r\nSubject: body",
      ),
    );

    expect(headers.get("content-type")).toBe("multipart/report; report-type=x");
    expect(headers.get("subject")).toBeNull();
    expect(headers.get("x")).toBeNull();
  });
});
