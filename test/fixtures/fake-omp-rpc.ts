/**
 * Fake omp RPC child for transport protocol tests.
 *
 * Run as `bun test/fixtures/fake-omp-rpc.ts <scenario>`; speaks JSON lines on
 * stdin/stdout and deliberately misbehaves in the ways a real child can:
 * partial lines, oversized frames, invalid JSON, duplicate settles, missing
 * fields, unknown event types and exits without a result.
 */
const scenario = process.argv[2] ?? "normal";
const decoder = new TextDecoder();

async function write(text: string): Promise<void> {
  await Bun.stdout.write(text);
}

async function send(frame: Record<string, unknown>): Promise<void> {
  await write(`${JSON.stringify(frame)}\n`);
}

function statsFrame(): Record<string, unknown> {
  const cost = Number(process.env.FAKE_COST ?? "0.01");
  const tokens = Number(process.env.FAKE_TOKENS ?? "120");
  const missing = Number(process.env.FAKE_MISSING_CALLS ?? "0");
  return {
    type: "response",
    command: "get_session_stats",
    success: true,
    data: {
      sessionId: "fake-session",
      cost,
      tokens: { input: tokens, output: 10, cacheRead: 0, cacheWrite: 0, total: tokens },
      tokensMissingCalls: missing,
      premiumRequests: 0,
      contextUsage: { tokens: 4000, contextWindow: 100000, percent: 4 },
    },
  };
}

function stateFrame(id: string | undefined): Record<string, unknown> {
  return {
    ...(id === undefined ? {} : { id }),
    type: "response",
    command: "get_state",
    success: true,
    data: {
      sessionId: "fake-session",
      isStreaming: false,
      isSettled: true,
      hasPendingAsyncWork: false,
      messageCount: 2,
      contextUsage: { tokens: 4000, contextWindow: 100000 },
    },
  };
}

async function normalPrompt(id: string | undefined): Promise<void> {
  await send({ type: "agent_start" });
  await send({ type: "turn_start" });
  await send({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "pong" }] },
  });
  await send({ type: "turn_end" });
  await send({ type: "agent_end" });
  await send({
    ...(id === undefined ? {} : { id }),
    type: "prompt_result",
    agentInvoked: true,
    status: "completed",
    sessionSettled: true,
  });
  await send({ type: "session_settled" });
}

async function chunkedNoise(): Promise<void> {
  const frame = JSON.stringify({
    type: "available_commands_update",
    commands: [{ name: "noise", description: "x".repeat(2 * 1024 * 1024) }],
  });
  const bytes = Buffer.from(frame, "utf8");
  const size = 256 * 1024;
  const count = Math.ceil(bytes.length / size);
  const chunkId = "noise-1";
  for (let index = 0; index < count; index += 1) {
    const part = bytes.subarray(index * size, (index + 1) * size);
    await send({
      type: "rpc_chunk",
      chunkId,
      index,
      count,
      byteLength: bytes.length,
      data: part.toString("base64"),
    });
  }
}

async function handlePrompt(id: string | undefined): Promise<void> {
  await send({
    ...(id === undefined ? {} : { id }),
    type: "response",
    command: "prompt",
    success: true,
    data: { agentInvoked: true },
  });
  switch (scenario) {
    case "normal":
      await normalPrompt(id);
      return;
    case "duplicate-settle":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "completed",
        sessionSettled: true,
      });
      await send({ type: "session_settled" });
      await send({ type: "session_settled" });
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "completed",
        sessionSettled: true,
      });
      return;
    case "partial": {
      const line = `${JSON.stringify({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "completed",
        sessionSettled: true,
      })}\n`;
      await write(line.slice(0, 7));
      await Bun.sleep(10);
      await write(line.slice(7, 19));
      await Bun.sleep(10);
      await write(line.slice(19));
      await send({ type: "session_settled" });
      return;
    }
    case "invalid-json":
      await write("this is not json\n");
      await normalPrompt(id);
      return;
    case "huge":
      await chunkedNoise();
      await normalPrompt(id);
      return;
    case "huge-line": {
      await write(`${JSON.stringify({ type: "noise", data: "y".repeat(2 * 1024 * 1024) })}\n`);
      await normalPrompt(id);
      return;
    }
    case "bad-chunk":
      await send({ type: "rpc_chunk", chunkId: "x", index: 0, count: 1, byteLength: 4, data: "!!!" });
      await normalPrompt(id);
      return;
    case "missing":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        sessionSettled: true,
      });
      return;
    case "unknown":
      await send({ type: "weird_future_frame", foo: 1 });
      await normalPrompt(id);
      return;
    case "exit-no-result":
      process.exit(0);
      return;
    case "crash-after-prompt":
      process.exit(9);
      return;
    case "steer":
      await Bun.sleep(100);
      await normalPrompt(id);
      return;
    case "late-settle":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "completed",
        sessionSettled: false,
      });
      await Bun.sleep(120);
      await send({ type: "session_settled" });
      return;
    case "turns":
      for (let turn = 0; turn < 6; turn += 1) await send({ type: "turn_end" });
      return;
    case "permission":
      await send({
        type: "extension_ui_request",
        id: "perm-1",
        method: "select",
        title: "allow?",
        options: ["yes", "no"],
      });
      return;
    case "hang":
      await Bun.sleep(120_000);
      return;
    case "stubborn":
      await Bun.sleep(120_000);
      return;
    case "no-cost":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "completed",
        sessionSettled: true,
      });
      await send({ type: "session_settled" });
      return;
    case "retryable-error":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "error",
        sessionSettled: true,
        error: { message: "provider overloaded", retryable: true },
      });
      return;
    case "cost-cap":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "prompt_result",
        agentInvoked: true,
        status: "error",
        sessionSettled: true,
        error: { message: "cost cap reached", retryable: false, code: "cost_cap" },
      });
      return;
    default:
      await normalPrompt(id);
  }
}

async function handle(line: string): Promise<void> {
  let command: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    command = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const type = typeof command.type === "string" ? command.type : "";
  const id = typeof command.id === "string" ? command.id : undefined;
  switch (type) {
    case "get_state":
      await send(stateFrame(id));
      return;
    case "get_session_stats":
      if (scenario === "no-cost") {
        await send({
          ...(id === undefined ? {} : { id }),
          type: "response",
          command: "get_session_stats",
          success: true,
          data: {
            sessionId: "fake-session",
            cost: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            tokensMissingCalls: 1,
            premiumRequests: 0,
          },
        });
        return;
      }
      await send(
        id === undefined ? statsFrame() : { ...statsFrame(), id },
      );
      return;
    case "prompt":
      await handlePrompt(id);
      return;
    case "steer":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "response",
        command: "steer",
        success: true,
        data: { queued: true },
      });
      return;
    case "abort":
      await send({
        ...(id === undefined ? {} : { id }),
        type: "response",
        command: "abort",
        success: true,
      });
      if (scenario === "stubborn") return;
      await send({
        type: "prompt_result",
        agentInvoked: true,
        status: "aborted",
        sessionSettled: true,
      });
      await send({ type: "session_settled" });
      return;
    default:
      await send({
        ...(id === undefined ? {} : { id }),
        type: "response",
        command: type,
        success: false,
        error: `unsupported fake command ${type}`,
      });
  }
}

async function main(): Promise<void> {
  if (scenario === "spawn-fail") process.exit(1);
  if (scenario === "no-ready") {
    await Bun.sleep(120_000);
    return;
  }
  await send({
    type: "ready",
    protocolVersion: 1,
    supportedProtocolVersions: [1, 2],
    maxFrameBytes: 1048576,
    maxReassembledFrameBytes: 67108864,
  });
  if (scenario === "stubborn") process.on("SIGTERM", () => {});
  if (scenario === "exit-after-ready") {
    process.exit(0);
    return;
  }
  const reader = Bun.stdin.stream().getReader();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) await handle(line);
      newline = buffer.indexOf("\n");
    }
  }
  if (scenario === "hang" || scenario === "stubborn") {
    await Bun.sleep(120_000);
    return;
  }
  process.exit(0);
}

void main();
