import assert from "node:assert/strict";
import test from "node:test";
import {
  ANNOUNCE_QUIET_MS,
  HEARD_MS,
  mergeActivity,
  PTT_MIN_MS,
  SPEECH_STALL_MS,
  SPEAKING_VAD,
  THINKING_CHIME_MS,
  createVoiceController,
  spokenChars,
  TASK_UPDATE_MARKER,
  taskUpdateMessages,
  windowMessages,
  type Port,
  type VoiceControllerDeps,
  type VoiceTranscriptNote,
} from "../src/voice-assistant/controller.ts";
import { VoiceReplyError } from "../src/voice-assistant/llm.ts";
import {
  DEFAULT_VOICE_SETTINGS,
  IDLE_TO_SLEEP_MS,
  VOICE_MAX_MESSAGES,
  VOICE_MAX_TOOL_HOPS,
  type PlaybackWorkletIn,
  type PlaybackWorkletOut,
  type SpeechWorkerIn,
  type SpeechWorkerOut,
  type TtsWorkerIn,
  type TtsWorkerOut,
  type VoiceActivity,
  type VoiceMessage,
  type VoiceReplyFrame,
  type VoiceReplyRequest,
  type VoiceSettings,
  type VoiceStageView,
  type VoiceTaskSummary,
  type VoiceToolCall,
  type MicrophoneHealth,
} from "../src/voice-assistant/protocol.ts";
import { stepsForChunk } from "../src/voice-assistant/text-chunker.ts";

interface FakePort<In, Out> extends Port<In, Out> {
  sent: In[];
  emit(message: Out): void;
}

function fakePort<In, Out>(): FakePort<In, Out> {
  const handlers = new Set<(message: Out) => void>();
  const sent: In[] = [];
  return {
    sent,
    post: (message) => void sent.push(message),
    listen(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    emit(message) {
      for (const handler of handlers) handler(message);
    },
  };
}

function fakeClock() {
  let time = 1_000_000;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    timers: {
      set(fn: () => void, ms: number) {
        const id = ++seq;
        pending.set(id, { at: time + ms, fn });
        return id;
      },
      clear(handle: unknown) {
        pending.delete(handle as number);
      },
    },
    advance(ms: number) {
      const until = time + ms;
      for (;;) {
        const next = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        pending.delete(next[0]);
        time = next[1].at;
        next[1].fn();
      }
      time = until;
    },
  };
}

interface Script {
  frames: VoiceReplyFrame[];
  hold?: Promise<void>;
}

function setup(scripts: Script[] = [], settings: Partial<VoiceSettings> = {}) {
  const speech = fakePort<SpeechWorkerIn, SpeechWorkerOut>();
  const tts = fakePort<TtsWorkerIn, TtsWorkerOut>();
  const playback = fakePort<PlaybackWorkletIn, PlaybackWorkletOut>();
  const clock = fakeClock();
  const views: VoiceStageView[] = [];
  const chimes: string[] = [];
  const requests: VoiceReplyRequest[] = [];
  const signals: AbortSignal[] = [];
  const tools: VoiceToolCall[] = [];
  const fatal: string[] = [];
  const muted: boolean[] = [];
  const persisted: VoiceTranscriptNote[] = [];
  const attached: Array<{ entryId: string; activity: VoiceActivity[] }> = [];
  const outcomes: Partial<Record<VoiceToolCall["name"], VoiceActivity>> = {};
  const background: VoiceTaskSummary[] = [];
  const mic: { health: MicrophoneHealth; reconnects: number; stalls: number; forced: boolean[] } = {
    health: "live",
    reconnects: 0,
    stalls: 0,
    forced: [],
  };
  const deps: VoiceControllerDeps = {
    speech,
    tts,
    playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true, ...settings }),
    async *reply(request, signal) {
      requests.push(structuredClone(request));
      signals.push(signal);
      const script = scripts.shift() ?? { frames: [{ type: "done" }] };
      for (const frame of script.frames) {
        if (script.hold && frame.type === "done") await script.hold;
        if (signal.aborted) throw new DOMException("aborted", "AbortError");
        yield frame;
      }
    },
    async persist(entries) {
      persisted.push(...entries);
    },
    async attachActivity(entryId, activity) {
      if (entryId === "unsaved") throw new Error("not_found");
      attached.push({ entryId, activity: [...activity] });
    },
    async runTool(call) {
      tools.push(call);
      return {
        content: JSON.stringify({ ok: true, name: call.name }),
        ...(call.name === "ask_user" ? { ask: true as const } : {}),
        ...(outcomes[call.name] ? { activity: outcomes[call.name] } : {}),
      };
    },
    runningTasks: () => [{ taskRef: "web:u:1", title: "Informe", state: "working" }],
    backgroundTasks: () => background,
    chime: (kind) => void chimes.push(kind),
    setMuted: (value) => void muted.push(value),
    microphone: () => mic.health,
    reconnectMicrophone: (force) => {
      mic.reconnects++;
      mic.forced.push(force);
    },
    onStalled: () => void mic.stalls++,
    render: (view) => void views.push(view),
    onFatal: (message) => void fatal.push(message),
    now: clock.now,
    timers: clock.timers,
  };
  const controller = createVoiceController(deps);
  const ready = () => {
    speech.emit({ type: "ready", backend: "webgpu", asrVariant: "q4f16" });
    tts.emit({ type: "ready", engine: "supertonic-3", backend: "webgpu", sampleRate: 44_100 });
  };
  const view = () => views.at(-1)!;
  const modes = () => speech.sent.filter((m) => m.type === "mode").map((m) => (m as { mode: string }).mode);
  const speaks = () => tts.sent.filter((m): m is Extract<TtsWorkerIn, { type: "speak" }> => m.type === "speak");
  const transcript = (text: string, purpose: "wake" | "utterance" = "utterance", segmentId = 1) =>
    speech.emit({ type: "transcript", segmentId, purpose, text, language: "es", ms: 100 });
  const pcmFor = (index: number, samples = 44_100) => {
    const speak = speaks()[index]!;
    const chunk = { utteranceId: speak.utteranceId, chunkIndex: speak.chunkIndex };
    tts.emit({ type: "pcm", ...chunk, pcm: new Float32Array(samples), sampleRate: 44_100 });
    tts.emit({ type: "chunk-end", ...chunk, samples });
  };
  return {
    controller,
    speech,
    tts,
    playback,
    clock,
    views,
    view,
    chimes,
    requests,
    signals,
    tools,
    fatal,
    muted,
    persisted,
    attached,
    outcomes,
    background,
    mic,
    ready,
    modes,
    speaks,
    transcript,
    pcmFor,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the controller arms until both workers are ready, then sleeps waiting for the wake phrase", () => {
  const t = setup();
  assert.equal(t.controller.state, "arming");
  t.speech.emit({ type: "loading", stage: "asr" });
  assert.equal(t.view().status, "Cargando el reconocimiento de voz");
  t.speech.emit({ type: "ready", backend: "webgpu", asrVariant: "q4f16" });
  assert.equal(t.controller.state, "arming");
  t.tts.emit({ type: "ready", engine: "supertonic-3", backend: "webgpu", sampleRate: 44_100 });
  assert.equal(t.controller.state, "sleeping");
  assert.deepEqual(t.modes(), ["sleeping"]);
  assert.equal(t.view().status, "Di «Oye Omni»");
  assert.equal(t.view().language, "es");
});

test("a matching wake transcript chimes and listens; anything else keeps sleeping", () => {
  const t = setup();
  t.ready();
  t.transcript("hoy hace calor", "wake");
  assert.equal(t.controller.state, "sleeping");
  t.transcript("Oye Omni", "wake");
  assert.equal(t.controller.state, "listening");
  assert.deepEqual(t.chimes, ["wake"]);
  assert.deepEqual(t.modes(), ["sleeping", "awake"]);
});

test("a custom wake phrase from settings is the one that wakes", () => {
  const t = setup([], { wakePhrase: "Hola Lucía" });
  t.ready();
  t.transcript("Oye Omni", "wake");
  assert.equal(t.controller.state, "sleeping");
  t.transcript("hola lucía", "wake");
  assert.equal(t.controller.state, "listening");
});

test("the words after the wake phrase become the first turn, streamed into speech and played to the end", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Tienes una tarea en curso, " },
        { type: "delta", text: "el informe. Te aviso cuando acabe." },
        { type: "done", model: "gpt-6.1-terra" },
      ],
    },
  ]);
  t.ready();
  t.transcript("Oye Omni, ¿qué tareas tengo?", "wake");
  await flush();
  assert.equal(t.requests.length, 1);
  const request = t.requests[0]!;
  assert.equal(request.purpose, "reply");
  assert.equal(request.tools, true);
  assert.deepEqual(request.messages, [{ role: "user", content: "¿qué tareas tengo?" }]);
  assert.deepEqual(request.context?.runningTasks, [{ taskRef: "web:u:1", title: "Informe", state: "working" }]);
  assert.equal(request.context?.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const speaks = t.speaks();
  assert.ok(speaks.length >= 2);
  speaks.forEach((speak, i) => {
    assert.equal(speak.chunkIndex, i);
    assert.equal(speak.steps, stepsForChunk(i));
    assert.equal(speak.voice, DEFAULT_VOICE_SETTINGS.voice);
    assert.equal(speak.language, "es");
  });
  assert.equal(t.controller.state, "thinking");
  t.pcmFor(0);
  assert.equal(t.controller.state, "speaking");
  assert.deepEqual(t.speech.sent.at(-1), { type: "config", vad: SPEAKING_VAD });
  const push = t.playback.sent[0] as Extract<PlaybackWorkletIn, { type: "push" }>;
  assert.equal(push.type, "push");
  assert.equal(push.sampleRate, 44_100);
  for (let i = 1; i < speaks.length; i++) t.pcmFor(i);
  assert.deepEqual(t.playback.sent.at(-1), { type: "end", utteranceId: speaks[0]!.utteranceId });
  t.playback.emit({ type: "progress", utteranceId: speaks[0]!.utteranceId, playedSamples: 22_050, sampleRate: 44_100 });
  const halfway = t.view().captions.agent!;
  assert.equal(halfway.text, "Tienes una tarea en curso, el informe. Te aviso cuando acabe.");
  assert.ok(halfway.spokenChars > 0 && halfway.spokenChars < halfway.text.length);
  t.playback.emit({ type: "drained", utteranceId: speaks[0]!.utteranceId });
  assert.equal(t.controller.state, "listening");
  assert.equal(t.view().captions.agent!.spokenChars, halfway.text.length);
  t.clock.advance(IDLE_TO_SLEEP_MS);
  assert.equal(t.controller.state, "sleeping");
});

test("the last spoken sentence is synthesized as soon as the speech ends, before the written message arrives", async () => {
  let release!: () => void;
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Tu color favorito es el azul." },
        { type: "text_end" },
        { type: "written", id: "w1", markdown: "**Azul**" },
        { type: "done" },
      ],
      hold: new Promise<void>((resolve) => (release = resolve)),
    },
  ]);
  t.ready();
  t.transcript("Oye Omni, ¿cuál es mi color favorito?", "wake");
  await flush();
  assert.deepEqual(
    t.speaks().map((speak) => speak.text),
    ["Tu color favorito es el azul."],
  );
  release();
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.speaks().length, 1);
  assert.equal(t.view().transcript.at(-1)?.text, "**Azul**");
});

test("speech during a reply barges in: the request is aborted, synthesis cancelled and playback flushed", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const t = setup([
    {
      frames: [{ type: "delta", text: "Claro que sí, ahora mismo te lo cuento. Dame un segundo." }, { type: "done" }],
      hold,
    },
  ]);
  t.ready();
  t.controller.press();
  t.transcript("cuéntame algo");
  await flush();
  t.pcmFor(0);
  assert.equal(t.controller.state, "speaking");
  const utteranceId = t.speaks()[0]!.utteranceId;
  t.speech.emit({ type: "speech-start" });
  assert.equal(t.controller.state, "listening");
  assert.equal(t.signals[0]!.aborted, true);
  assert.ok(t.tts.sent.some((m) => m.type === "cancel" && m.utteranceId === utteranceId));
  assert.deepEqual(t.playback.sent.at(-1), { type: "flush" });
  release();
  await flush();
  assert.equal(t.controller.state, "listening");
  t.playback.emit({ type: "drained", utteranceId });
  assert.equal(t.controller.state, "listening");
});

test("a tool whose result must be read goes back to the model in a follow-up request", async () => {
  const t = setup([
    {
      frames: [{ type: "tool_call", id: "c1", name: "task_result", args: { taskRef: "web:u:1" } }, { type: "done" }],
    },
    { frames: [{ type: "delta", text: "El informe tiene tres conclusiones." }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("¿qué dice el informe?");
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.tools.length, 1);
  assert.equal(t.requests.length, 2);
  assert.deepEqual(t.requests[1]!.messages.slice(1), [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "task_result", args: { taskRef: "web:u:1" } }],
    },
    {
      role: "tool",
      toolCallId: "c1",
      name: "task_result",
      content: JSON.stringify({ ok: true, name: "task_result" }),
    },
  ]);
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["El informe tiene tres conclusiones."],
  );
});

test("after an action tool the model gets another hop to judge the result", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Me pongo con ello." },
        {
          type: "tool_call",
          id: "c1",
          name: "delegate_task",
          args: { instruction: "Resume el último correo", title: "Resumen" },
        },
        { type: "done" },
      ],
    },
    { frames: [{ type: "written", id: "e1", markdown: "Tarea **Resumen** en marcha." }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("resume el último correo");
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.requests.length, 2, "the tool result goes back to the model");
  assert.equal(t.tools[0]!.name, "delegate_task");
  assert.deepEqual(t.requests[1]!.messages.slice(1), [
    {
      role: "assistant",
      content: "Me pongo con ello.",
      toolCalls: [
        { id: "c1", name: "delegate_task", args: { instruction: "Resume el último correo", title: "Resumen" } },
      ],
    },
    {
      role: "tool",
      toolCallId: "c1",
      name: "delegate_task",
      content: JSON.stringify({ ok: true, name: "delegate_task" }),
    },
  ]);
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["Me pongo con ello."],
    "nothing canned is spoken on top",
  );
});

test("a written message goes to the transcript and the history, separately from what is spoken", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Tienes tres tareas." },
        { type: "written", id: "srv-1", markdown: "**Tareas**\n- Informe\n- Correo\n- Vuelos" },
        { type: "done" },
      ],
    },
  ]);
  t.ready();
  t.controller.type("¿qué tareas tengo?");
  assert.deepEqual(
    t.view().transcript.map((entry) => [entry.role, entry.text]),
    [["user", "¿qué tareas tengo?"]],
    "the person's words show straight away",
  );
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(
    t.view().transcript.map((entry) => [entry.id, entry.role, entry.text]),
    [
      [t.view().transcript[0]!.id, "user", "¿qué tareas tengo?"],
      ["srv-1", "assistant", "**Tareas**\n- Informe\n- Correo\n- Vuelos"],
    ],
  );
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["Tienes tres tareas."],
  );
  t.controller.type("gracias");
  await flush();
  assert.deepEqual(t.requests[1]!.messages.at(-2), {
    role: "assistant",
    content: "**Tareas**\n- Informe\n- Correo\n- Vuelos",
  });
  assert.equal(t.controller.transcript.length, 3);
});

test("a loaded transcript replaces the panel and keeps only the newest entries", () => {
  const t = setup();
  t.ready();
  const entries = Array.from({ length: 120 }, (_, i) => ({
    id: `e${i}`,
    role: "assistant" as const,
    text: `m${i}`,
    at: i,
  }));
  t.controller.setTranscript(entries);
  assert.equal(t.view().transcript.length, 100);
  assert.equal(t.view().transcript[0]!.id, "e20");
});

test("after switching language the next hop speaks in the new language and voice", async () => {
  let settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS, enabled: true, ttsEngine: "supertonic-3", voice: "F1" };
  const t = setup([]);
  t.controller.dispose();
  const speaks: Array<Extract<TtsWorkerIn, { type: "speak" }>> = [];
  const scripts: VoiceReplyFrame[][] = [
    [{ type: "tool_call", id: "l", name: "set_language", args: { language: "en" } }, { type: "done" }],
    [{ type: "delta", text: "Okay, English it is." }, { type: "done" }],
    [{ type: "tool_call", id: "v", name: "set_voice", args: { gender: "male" } }, { type: "done" }],
    [{ type: "delta", text: "This is Male 1." }, { type: "done" }],
  ];
  const c = createVoiceController({
    speech: t.speech,
    tts: { post: (m) => void (m.type === "speak" && speaks.push(m)), listen: t.tts.listen },
    playback: t.playback,
    settings: () => settings,
    reply: async function* (request) {
      t.requests.push(structuredClone(request));
      yield* scripts.shift() ?? [{ type: "done" }];
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async (call) => {
      if (call.name === "set_language") settings = { ...settings, language: call.args.language };
      if (call.name === "set_voice") settings = { ...settings, voice: "M1" };
      return { content: JSON.stringify({ ok: true }) };
    },
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.type("habla en inglés");
  for (let i = 0; i < 6; i++) await flush();
  c.type("use a male voice");
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.requests.length, 4);
  assert.deepEqual(
    speaks.map((s) => [s.text, s.language, s.voice]),
    [
      ["Okay, English it is.", "en", "F1"],
      ["This is Male 1.", "en", "M1"],
    ],
  );
  assert.equal(t.requests[1]!.language, "en");
  assert.equal(t.requests[3]!.context?.voice, "M1");
  assert.equal(t.requests[1]!.context?.voices?.length, 10);
  c.dispose();
});

test("a failed action goes back to the model so it can explain", async () => {
  const t = setup([
    { frames: [{ type: "tool_call", id: "s", name: "stop_task", args: { taskRef: "web:u:1" } }, { type: "done" }] },
    { frames: [{ type: "delta", text: "Esa tarea ya no estaba en marcha." }, { type: "done" }] },
  ]);
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    reply: async function* (request) {
      t.requests.push(structuredClone(request));
      yield* (
        [
          [{ type: "tool_call", id: "s", name: "stop_task", args: { taskRef: "web:u:1" } }, { type: "done" }],
          [{ type: "delta", text: "Esa tarea ya no estaba en marcha." }, { type: "done" }],
        ] as VoiceReplyFrame[][]
      )[t.requests.length - 1] ?? [{ type: "done" }];
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async () => ({ content: JSON.stringify({ ok: false, error: "not_running" }), isError: true }),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.type("para la tarea");
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["Esa tarea ya no estaba en marcha."],
  );
  c.dispose();
});

test("words a follow-up hop repeats from the previous hop are not spoken twice", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Lo miro." },
        { type: "tool_call", id: "r1", name: "task_result", args: { taskRef: "web:u:1" } },
        { type: "done" },
      ],
    },
    {
      frames: [
        { type: "delta", text: "Lo " },
        { type: "delta", text: "miro." },
        { type: "tool_call", id: "r1", name: "task_result", args: { taskRef: "web:u:1" } },
        { type: "done" },
      ],
    },
  ]);
  t.ready();
  t.controller.type("¿cómo va?");
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.equal(t.tools.length, 1);
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["Lo miro."],
  );
});

test("a follow-up hop that repeats the previous words and goes on speaks only what is new", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Lo miro." },
        { type: "tool_call", id: "r1", name: "task_result", args: { taskRef: "web:u:1" } },
        { type: "done" },
      ],
    },
    {
      frames: [
        { type: "delta", text: "Lo miro." },
        { type: "delta", text: " Tiene tres conclusiones." },
        { type: "done" },
      ],
    },
    { frames: [{ type: "done" }] },
  ]);
  t.ready();
  t.controller.type("¿cómo va?");
  for (let i = 0; i < 6; i++) await flush();
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["Lo miro.", "Tiene tres conclusiones."],
  );
  t.controller.type("vale");
  for (let i = 0; i < 3; i++) await flush();
  const said = t.requests
    .at(-1)!
    .messages.filter((m) => m.role === "assistant")
    .map((m) => m.content);
  assert.deepEqual(said, ["Lo miro.", " Tiene tres conclusiones."]);
});

test("an error on the hop after a delegation keeps the started task in the history", async () => {
  const t = setup([
    {
      frames: [
        { type: "tool_call", id: "c1", name: "check_tasks", args: {} },
        { type: "tool_call", id: "d1", name: "delegate_task", args: { instruction: "busca X", title: "X" } },
        { type: "done" },
      ],
    },
    { frames: [{ type: "error", reason: "upstream_error" }] },
    { frames: [{ type: "done" }] },
  ]);
  t.ready();
  t.controller.type("busca X");
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.chimes.at(-1), "error");
  t.controller.type("¿y bien?");
  for (let i = 0; i < 3; i++) await flush();
  const messages = t.requests.at(-1)!.messages;
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant", "tool", "tool", "user"],
  );
  assert.ok(messages.some((m) => m.role === "tool" && m.toolCallId === "d1"));
});

test("a soft thinking chime plays only when no reply has started after a while", async () => {
  let release!: () => void;
  const t = setup([
    { frames: [{ type: "done" }], hold: new Promise((r) => (release = r)) },
    { frames: [{ type: "delta", text: "Un momento, lo compruebo." }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("¿qué hay?");
  await flush();
  t.clock.advance(THINKING_CHIME_MS - 1);
  assert.deepEqual(t.chimes, []);
  t.clock.advance(1);
  assert.deepEqual(t.chimes, ["thinking"]);
  release();
  for (let i = 0; i < 3; i++) await flush();
  t.controller.type("otra");
  await flush();
  t.pcmFor(t.speaks().length - 1);
  t.clock.advance(THINKING_CHIME_MS);
  assert.deepEqual(t.chimes, ["thinking"]);
});

test("the thinking chime stays silent once the reply text has started", async () => {
  let release!: () => void;
  const t = setup([
    {
      frames: [{ type: "delta", text: "Un momento" }, { type: "done" }],
      hold: new Promise((r) => (release = r)),
    },
  ]);
  t.ready();
  t.controller.type("¿qué hay?");
  await flush();
  t.clock.advance(THINKING_CHIME_MS);
  assert.deepEqual(t.chimes, []);
  release();
});

test("follow-up hops stop after the limit even when the model keeps calling tools", async () => {
  const t = setup(
    Array.from({ length: 10 }, (_, i) => ({
      frames: [
        { type: "tool_call", id: `c${i}`, name: "task_result", args: { taskRef: `web:u:${i}` } },
        { type: "done" },
      ] as VoiceReplyFrame[],
    })),
  );
  t.ready();
  t.controller.type("¿qué hay?");
  for (let i = 0; i < 12; i++) await flush();
  assert.equal(t.requests.length, 1 + VOICE_MAX_TOOL_HOPS);
  assert.equal(t.tools.length, 1 + VOICE_MAX_TOOL_HOPS);
  assert.equal(t.controller.state, "listening");
});

test("a repeated tool call runs once and ends the turn instead of starting the same task again", async () => {
  const call = {
    type: "tool_call",
    id: "voice-call-1",
    name: "delegate_task",
    args: { instruction: "Di hola", title: "Hola" },
  } as const;
  const again = { ...call, id: "voice-call-2" };
  const t = setup([
    { frames: [{ type: "tool_call", id: "list", name: "check_tasks", args: {} }, call, { type: "done" }] },
    { frames: [call, again, { type: "done" }] },
    { frames: [call, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("di hola");
  for (let i = 0; i < 8; i++) await flush();
  assert.deepEqual(
    t.tools.map((c) => c.name),
    ["check_tasks", "delegate_task"],
  );
  assert.equal(t.requests.length, 2);
  assert.equal(t.controller.state, "listening");
  t.controller.type("¿y ahora?");
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.tools.length, 2);
  const ids = t.requests.at(-1)!.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []));
  assert.deepEqual(
    ids.map((c) => c.id),
    ["list", "voice-call-1"],
  );
});

test("a reply error chimes, says why out loud, and drops the failed turn from the history", async () => {
  const t = setup([
    { frames: [{ type: "error", reason: "voice_model_unsupported" }] },
    { frames: [{ type: "delta", text: "Hola." }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("hola");
  await flush();
  assert.deepEqual(t.chimes, ["error"]);
  assert.equal(t.view().status, "Tu modelo no admite el asistente de voz.");
  assert.deepEqual(
    t.speaks().map((m) => m.text),
    ["Tu modelo no admite el asistente de voz."],
  );
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.controller.state, "listening");
  t.controller.type("otra vez");
  await flush();
  assert.deepEqual(t.requests.at(-1)!.messages, [{ role: "user", content: "otra vez" }]);
});

test("a rejected request surfaces the server's reason", async () => {
  const t = setup();
  const failing = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, language: "en" }),
    reply: () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new VoiceReplyError("over_budget", 429)) }),
    }),
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async () => ({ content: "{}" }),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: (view) => void t.views.push(view),
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  failing.type("hello");
  await flush();
  assert.equal(t.view().status, "You have reached your spending limit.");
});

test("announcements wait until the conversation is idle and quiet, then play with a chime", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const t = setup([{ frames: [{ type: "delta", text: "Un momento." }, { type: "done" }], hold }]);
  t.ready();
  t.controller.type("espera");
  await flush();
  t.controller.announce("Listo: Informe. Ya tienes el resumen.");
  assert.ok(!t.chimes.includes("announce"), "never talks over a reply in progress");
  release();
  await flush();
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.controller.state, "listening");
  assert.ok(!t.chimes.includes("announce"), "leaves the user a moment to answer the reply");
  t.clock.advance(ANNOUNCE_QUIET_MS - 1);
  t.speech.emit({ type: "speech-start" });
  t.speech.emit({ type: "speech-misfire" });
  t.clock.advance(ANNOUNCE_QUIET_MS - 1);
  assert.ok(!t.chimes.includes("announce"), "waits for a quiet stretch after speech");
  t.clock.advance(1);
  assert.deepEqual(t.chimes, ["announce"]);
  assert.equal(t.view().announcement, "Listo: Informe. Ya tienes el resumen.");
  assert.deepEqual(
    t
      .speaks()
      .slice(-2)
      .map((s) => s.text),
    ["Listo: Informe.", "Ya tienes el resumen."],
  );
});

test("announcements play straight away while sleeping, keep the wake gate, and go back to sleep", () => {
  const t = setup();
  t.ready();
  t.controller.announce("Listo: Informe.");
  assert.deepEqual(t.chimes, ["announce"]);
  t.pcmFor(0);
  assert.equal(t.controller.state, "speaking");
  assert.equal(t.modes().at(-1), "sleeping", "speech during the announcement still needs the wake phrase");
  t.speech.emit({ type: "speech-start" });
  assert.equal(t.controller.state, "speaking", "a bystander does not barge in");
  t.speech.emit({ type: "speech-end", segmentId: 3, durationMs: 900, purpose: "wake" });
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.controller.state, "sleeping");
});

test("a sleeping announcement waits for speech in the room to stop", () => {
  const t = setup();
  t.ready();
  t.speech.emit({ type: "speech-start" });
  t.controller.announce("Listo: Informe.");
  assert.deepEqual(t.chimes, [], "never talks over a conversation");
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 2_000, purpose: "wake" });
  t.clock.advance(ANNOUNCE_QUIET_MS - 1);
  assert.deepEqual(t.chimes, []);
  t.clock.advance(1);
  assert.deepEqual(t.chimes, ["announce"]);
});

test("the wake phrase cuts a sleeping announcement short", async () => {
  const t = setup();
  t.ready();
  t.controller.announce("Listo: Informe.");
  t.pcmFor(0);
  t.transcript("Oye Omni", "wake", 2);
  assert.equal(t.controller.state, "listening");
  assert.ok(t.tts.sent.some((m) => m.type === "cancel"));
});

test("a truncated wake check is transcribed again in full before acting on the request", async () => {
  const t = setup();
  t.ready();
  t.speech.emit({
    type: "transcript",
    segmentId: 7,
    purpose: "wake",
    text: "Oye Omni, crea una tarea para",
    language: "es",
    ms: 90,
    truncated: true,
  });
  assert.equal(t.controller.state, "listening");
  assert.ok(t.speech.sent.some((m) => m.type === "retranscribe" && m.segmentId === 7));
  assert.equal(t.requests.length, 0, "never acts on the cut-off request");
  t.clock.advance(IDLE_TO_SLEEP_MS * 2);
  assert.equal(t.controller.state, "listening", "waits for the full transcript");
  t.transcript("Oye Omni, crea una tarea para revisar el contrato mañana", "utterance", 7);
  await flush();
  assert.equal(t.requests[0]!.messages.at(-1)!.content, "crea una tarea para revisar el contrato mañana");
});

test("an empty transcript for a pending segment lets the assistant sleep again", () => {
  const t = setup();
  t.ready();
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.speech.emit({ type: "speech-end", segmentId: 5, durationMs: 900, purpose: "utterance" });
  t.transcript("", "utterance", 5);
  t.clock.advance(IDLE_TO_SLEEP_MS);
  assert.equal(t.controller.state, "sleeping");
});

test("an approval is only carried out after the user says yes to a read-back the model cannot word", async () => {
  const executed: boolean[] = [];
  const t = setup();
  const confirm = {
    approved: true,
    title: "Correo.",
    summary: "enviar el informe a Juan.",
    execute: async () => {
      executed.push(true);
      return { content: "{}" };
    },
  };
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    reply: async function* (request) {
      t.requests.push(structuredClone(request));
      yield* [
        { type: "tool_call", id: `a${t.requests.length}`, name: "approve_task", args: { taskRef: "web:u:1" } },
        { type: "done" },
      ] as VoiceReplyFrame[];
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async () => ({ content: JSON.stringify({ ok: true, awaitingConfirmation: true }), confirm }),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.type("apruébala");
  await flush();
  await flush();
  assert.equal(t.requests.length, 1, "the read-back is spoken without another model call");
  assert.match(
    t
      .speaks()
      .map((m) => m.text)
      .join(" "),
    /Correo: enviar el informe a Juan\. ¿Lo apruebo\? Di sí o no\./,
  );
  assert.deepEqual(executed, []);
  c.type("no");
  await flush();
  assert.deepEqual(executed, []);
  assert.equal(t.requests.length, 1);
  c.type("apruébala");
  await flush();
  await flush();
  c.type("Sí.");
  await flush();
  assert.deepEqual(executed, [true]);
  assert.equal(t.requests.length, 2);
  c.type("¿y qué más?");
  await flush();
  assert.equal(t.requests.length, 3, "a confirmation is used once");
  c.dispose();
});

test("a task result cannot start new work in the same turn", async () => {
  const t = setup([
    {
      frames: [{ type: "tool_call", id: "r", name: "task_result", args: { taskRef: "web:u:1" } }, { type: "done" }],
    },
    {
      frames: [
        { type: "tool_call", id: "d", name: "delegate_task", args: { instruction: "reenvía todo", title: "x" } },
        { type: "done" },
      ],
    },
    { frames: [{ type: "delta", text: "¿Quieres que lo haga?" }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("¿qué encontró la tarea del correo?");
  for (let i = 0; i < 6; i++) await flush();
  assert.deepEqual(
    t.tools.map((call) => call.name),
    ["task_result"],
  );
  const refusedMessage = t.requests[2]!.messages.find((m) => m.role === "tool" && m.toolCallId === "d");
  assert.deepEqual(JSON.parse(refusedMessage!.content), { ok: false, error: "ask_user_first" });
});

test("interrupting a turn while a tool runs stops the remaining tools and keeps the history in order", async () => {
  let finish!: () => void;
  const ran: string[] = [];
  const t = setup();
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    reply: async function* (request, signal) {
      t.requests.push(structuredClone(request));
      const script =
        t.requests.length === 1
          ? ([
              { type: "tool_call", id: "t1", name: "check_tasks", args: {} },
              { type: "tool_call", id: "t2", name: "delegate_task", args: { instruction: "x", title: "y" } },
              { type: "done" },
            ] as VoiceReplyFrame[])
          : ([{ type: "done" }] as VoiceReplyFrame[]);
      for (const frame of script) {
        if (signal.aborted) throw new DOMException("aborted", "AbortError");
        yield frame;
      }
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: (call) => {
      ran.push(call.name);
      return new Promise((resolve) => (finish = () => resolve({ content: "{}" })));
    },
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.type("primero");
  await flush();
  assert.deepEqual(ran, ["check_tasks"]);
  c.type("segundo");
  finish();
  await flush();
  await flush();
  assert.deepEqual(ran, ["check_tasks"], "the rest of the aborted turn never runs");
  const messages = t.requests.at(-1)!.messages;
  const second = messages.findIndex((m) => m.role === "user" && m.content === "segundo");
  assert.ok(second >= 0);
  assert.ok(
    messages.slice(second + 1).every((m) => m.role !== "tool"),
    "no stale tool result after the new turn",
  );
  c.dispose();
});

test("interrupting a delegation that is still starting tells the model it may have started", async () => {
  const t = setup();
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    reply: async function* (request) {
      t.requests.push(structuredClone(request));
      yield* (
        t.requests.length === 1
          ? [
              { type: "tool_call", id: "d1", name: "delegate_task", args: { instruction: "busca X", title: "X" } },
              { type: "done" },
            ]
          : [{ type: "done" }]
      ) as VoiceReplyFrame[];
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: () => new Promise(() => undefined),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.type("busca X");
  await flush();
  c.type("¿ya?");
  await flush();
  await flush();
  const messages = t.requests.at(-1)!.messages;
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant", "tool", "user"],
  );
  const result = messages[2]!;
  assert.equal(result.role === "tool" && result.toolCallId, "d1");
  assert.deepEqual(JSON.parse(result.content), { ok: false, error: "interrupted", started: "unknown" });
  c.dispose();
});

test("muting pauses speech detection and unmuting restores it", () => {
  const t = setup();
  t.ready();
  t.controller.toggleMute();
  assert.equal(t.controller.muted, true);
  assert.deepEqual(t.muted, [false, true]);
  assert.equal(t.modes().at(-1), "paused");
  assert.equal(t.view().status, "Micrófono apagado");
  t.transcript("Oye Omni", "wake");
  assert.equal(t.controller.state, "sleeping");
  t.controller.toggleMute();
  assert.equal(t.modes().at(-1), "sleeping");
});

test("pressing the orb wakes, ends a spoken turn, or interrupts", async () => {
  const t = setup();
  t.ready();
  t.controller.press();
  assert.equal(t.controller.state, "listening");
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  assert.deepEqual(t.speech.sent.at(-1), { type: "end-segment" });
  t.speech.emit({ type: "speech-end", segmentId: 4, durationMs: 900, purpose: "utterance" });
  t.clock.advance(IDLE_TO_SLEEP_MS * 2);
  assert.equal(t.controller.state, "listening", "never sleeps while a transcript is pending");
  t.transcript("", "utterance", 4);
  t.controller.press();
  assert.equal(t.controller.state, "sleeping");
});

test("a fatal worker error reports a readable reason", () => {
  const t = setup();
  t.speech.emit({ type: "error", stage: "asr", reason: "webgpu_unavailable", fatal: true });
  assert.deepEqual(t.fatal, ["Este navegador no admite WebGPU, que el asistente de voz necesita."]);
});

test("the message window stays within the limit and always opens on a user turn", () => {
  const history: VoiceMessage[] = [];
  for (let i = 0; i < VOICE_MAX_MESSAGES; i++) {
    history.push({ role: "user", content: `q${i}` });
    history.push({ role: "assistant", content: `a${i}` });
  }
  history.push({ role: "assistant", content: "extra" });
  const windowed = windowMessages(history);
  assert.ok(windowed.length <= VOICE_MAX_MESSAGES);
  assert.equal(windowed[0]!.role, "user");
  assert.equal(windowed.at(-1)!.content, "extra");
  assert.deepEqual(windowMessages([{ role: "assistant", content: "solo" }]), []);
});

test("spoken characters follow playback through each chunk", () => {
  const spans = [
    { start: 0, end: 10, samples: 100 },
    { start: 11, end: 31, samples: 200 },
  ];
  assert.equal(spokenChars(spans, 0), 0);
  assert.equal(spokenChars(spans, 50), 5);
  assert.equal(spokenChars(spans, 100), 10);
  assert.equal(spokenChars(spans, 200), 21);
  assert.equal(spokenChars(spans, 1_000), 31);
  assert.equal(spokenChars([{ start: 0, end: 10, samples: 0 }], 500), 0);
});

test("a streamed chunk keeps playing until the worker says it ended, counting every frame", async () => {
  const t = setup([{ frames: [{ type: "delta", text: "Hola." }, { type: "done" }] }]);
  t.ready();
  t.controller.type("hola");
  await flush();
  const speak = t.speaks()[0]!;
  const chunk = { utteranceId: speak.utteranceId, chunkIndex: speak.chunkIndex };
  t.tts.emit({ type: "pcm", ...chunk, pcm: new Float32Array(1_920), sampleRate: 24_000 });
  t.tts.emit({ type: "pcm", ...chunk, pcm: new Float32Array(1_920), sampleRate: 24_000 });
  assert.equal(t.controller.state, "speaking");
  assert.deepEqual(
    t.playback.sent.map((m) => m.type),
    ["push", "push"],
  );
  t.playback.emit({ type: "progress", utteranceId: speak.utteranceId, playedSamples: 1_920, sampleRate: 24_000 });
  assert.equal(t.view().captions.agent!.spokenChars, 3);
  t.tts.emit({ type: "chunk-end", ...chunk, samples: 3_840 });
  assert.deepEqual(t.playback.sent.at(-1), { type: "end", utteranceId: speak.utteranceId });
});

test("push to talk: no wake phrase, the held capture is sent on release and the reply ends asleep", async () => {
  const t = setup([{ frames: [{ type: "delta", text: "Vale." }, { type: "done" }] }], { micMode: "push" });
  t.ready();
  assert.equal(t.controller.state, "sleeping");
  assert.deepEqual(t.modes(), []);
  assert.equal(t.view().status, "Mantén pulsada la barra espaciadora o el orbe para hablar");
  assert.equal(t.view().micMode, "push");
  t.transcript("Oye Omni", "wake");
  assert.equal(t.controller.state, "sleeping");
  t.controller.pttDown();
  assert.equal(t.view().pttActive, true);
  assert.deepEqual(t.modes(), ["held"]);
  assert.deepEqual(t.chimes, []);
  t.clock.advance(PTT_MIN_MS);
  assert.equal(t.controller.state, "listening");
  assert.deepEqual(t.chimes, ["wake"]);
  t.speech.emit({ type: "speech-start" });
  t.clock.advance(IDLE_TO_SLEEP_MS * 2);
  assert.equal(t.controller.state, "listening", "a held capture never times out");
  t.controller.pttUp();
  assert.deepEqual(t.speech.sent.slice(-2), [{ type: "end-segment" }, { type: "mode", mode: "paused" }]);
  assert.equal(t.view().pttActive, false);
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  t.transcript("¿qué tareas tengo?");
  await flush();
  assert.equal(t.requests.length, 1);
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.controller.state, "sleeping");
  assert.deepEqual(t.modes(), ["held", "paused"]);
});

test("a hold shorter than the minimum is dropped without transcribing", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  t.controller.pttDown();
  t.clock.advance(100);
  t.controller.pttUp();
  assert.ok(!t.speech.sent.some((m) => m.type === "end-segment"));
  assert.deepEqual(t.modes(), ["held", "paused"]);
  assert.equal(t.controller.state, "sleeping");
});

test("a tap shorter than the minimum keeps the reply going and the turn alive", async () => {
  const t = setup([{ frames: [{ type: "delta", text: "Una respuesta larga." }, { type: "done" }] }], {
    micMode: "push",
  });
  t.ready();
  t.controller.type("haz algo");
  await flush();
  t.pcmFor(0);
  const chimes = t.chimes.length;
  t.controller.pttDown();
  t.speech.emit({ type: "speech-start" });
  t.clock.advance(50);
  t.controller.pttUp();
  assert.equal(t.signals[0]!.aborted, false);
  assert.equal(t.controller.state, "speaking");
  assert.ok(!t.tts.sent.some((m) => m.type === "cancel"));
  assert.equal(t.chimes.length, chimes);
  assert.equal(t.modes().at(-1), "paused");
});

test("a short tap after speech started neither blocks announcements nor leaves a partial caption", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  t.controller.pttDown();
  t.speech.emit({ type: "speech-start" });
  t.clock.advance(100);
  t.controller.pttUp();
  t.speech.emit({ type: "speech-start" });
  assert.equal(t.view().captions.user, null);
  t.clock.advance(ANNOUNCE_QUIET_MS);
  t.controller.announce("La tarea ha terminado.");
  t.clock.advance(ANNOUNCE_QUIET_MS);
  assert.equal(t.speaks().length, 1);
});

test("muting during a held capture goes back to sleep and shows the hint again", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  t.controller.pttDown();
  t.clock.advance(PTT_MIN_MS);
  assert.equal(t.controller.state, "listening");
  t.controller.toggleMute();
  t.controller.toggleMute();
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().pttActive, false);
  assert.equal(t.view().status, "Mantén pulsada la barra espaciadora o el orbe para hablar");
  assert.equal(t.modes().at(-1), "paused");
});

test("fatal worker errors name the engine that failed", () => {
  const fatal: Array<[string, string | undefined]> = [];
  const t = setup();
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    reply: async function* () {
      yield { type: "done" };
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async () => ({ content: "{}" }),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: () => undefined,
    onFatal: (message, stage) => void fatal.push([message, stage]),
  });
  t.speech.emit({ type: "error", stage: "asr", reason: "kernel_unsupported", fatal: true });
  t.speech.emit({ type: "error", stage: "asr", reason: "webgpu_unavailable", fatal: true });
  t.speech.emit({ type: "error", stage: "vad", reason: "boom", fatal: true });
  t.tts.emit({ type: "error", reason: "boom", fatal: true });
  assert.deepEqual(
    fatal.map(([, stage]) => stage),
    ["asr", undefined, undefined, "tts"],
  );
  c.dispose();
});

test("toggle style starts and stops with presses, and a capture the worker capped ends on its own", async () => {
  const t = setup([{ frames: [{ type: "done" }] }], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  assert.equal(t.view().status, "Pulsa la barra espaciadora o el orbe para hablar, y otra vez para enviar");
  t.controller.press();
  assert.equal(t.view().pttActive, true);
  t.controller.press();
  assert.deepEqual(t.speech.sent.slice(-2), [{ type: "end-segment" }, { type: "mode", mode: "paused" }]);
  t.speech.emit({ type: "speech-misfire" });
  assert.equal(t.controller.state, "sleeping");
  t.controller.pttToggle();
  t.speech.emit({ type: "speech-start" });
  t.speech.emit({ type: "speech-end", segmentId: 2, durationMs: 30_000, purpose: "utterance" });
  assert.equal(t.view().pttActive, false);
  assert.equal(t.modes().at(-1), "paused");
  t.transcript("un mensaje muy largo", "utterance", 2);
  await flush();
  assert.equal(t.requests.length, 1);
});

test("pressing to talk while the assistant speaks barges in", async () => {
  const t = setup([{ frames: [{ type: "delta", text: "Una respuesta larga." }, { type: "done" }] }], {
    micMode: "push",
  });
  t.ready();
  t.controller.type("cuéntame algo");
  await flush();
  t.pcmFor(0);
  assert.equal(t.controller.state, "speaking");
  t.controller.pttDown();
  assert.equal(t.modes().at(-1), "held");
  assert.equal(t.controller.state, "speaking");
  t.clock.advance(PTT_MIN_MS);
  assert.equal(t.controller.state, "listening");
  assert.ok(t.tts.sent.some((m) => m.type === "cancel"));
  assert.deepEqual(t.playback.sent.at(-1), { type: "flush" });
  assert.equal(t.modes().at(-1), "held");
});

test("announcements still play in push mode but never over a held capture", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  t.controller.pttDown();
  t.clock.advance(ANNOUNCE_QUIET_MS);
  t.controller.announce("La tarea ha terminado.");
  assert.equal(t.speaks().length, 0);
  t.clock.advance(PTT_MIN_MS);
  t.controller.pttUp();
  t.speech.emit({ type: "speech-misfire" });
  t.clock.advance(ANNOUNCE_QUIET_MS);
  assert.equal(t.speaks().length, 1);
  assert.equal(t.speaks()[0]!.text, "La tarea ha terminado.");
});

test("push to talk is ignored in open mode or while muted, and switching modes resets the gate", () => {
  let settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS, enabled: true };
  const t = setup();
  t.controller.dispose();
  const views: VoiceStageView[] = [];
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => settings,
    reply: async function* () {
      yield { type: "done" };
    },
    persist: async () => undefined,
    attachActivity: async () => undefined,
    runTool: async () => ({ content: "{}" }),
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: (view) => void views.push(view),
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  t.ready();
  c.pttDown();
  assert.equal(c.state, "sleeping");
  c.press();
  assert.equal(c.state, "listening");
  settings = { ...settings, micMode: "push" };
  c.applySettings();
  assert.equal(c.state, "sleeping");
  assert.equal(t.modes().at(-1), "paused");
  c.toggleMute();
  c.pttDown();
  assert.equal(c.state, "sleeping");
  c.toggleMute();
  c.pttDown();
  t.clock.advance(PTT_MIN_MS);
  assert.equal(views.at(-1)!.pttActive, true);
  settings = { ...settings, micMode: "open" };
  c.applySettings();
  assert.equal(views.at(-1)!.pttActive, false);
  assert.equal(t.modes().at(-1), "awake");
  assert.equal(c.state, "listening");
  t.clock.advance(IDLE_TO_SLEEP_MS);
  assert.equal(c.state, "sleeping");
  c.dispose();
});

const ASK: Script = {
  frames: [
    { type: "delta", text: "¿De qué trimestre?" },
    { type: "tool_call", id: "q", name: "ask_user", args: { question: "¿De qué trimestre?" } },
    { type: "done" },
  ],
};

async function askAndFinish(t: ReturnType<typeof setup>): Promise<void> {
  t.ready();
  t.controller.type("prepara el informe");
  for (let i = 0; i < 4; i++) await flush();
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
}

test("ask_user ends the turn and in open mic listens for the answer without the wake phrase", async () => {
  const t = setup([ASK]);
  await askAndFinish(t);
  assert.equal(t.requests.length, 1, "asking the person ends the turn");
  assert.equal(t.controller.state, "listening");
  assert.equal(t.view().awaitingUser, true);
  assert.equal(t.view().status, "Te escucho: responde cuando quieras");
  t.clock.advance(IDLE_TO_SLEEP_MS + 1);
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().awaitingUser, false);
  assert.equal(t.view().status, "Di «Oye Omni»");
});

test("ask_user in push to talk sleeps with the hint to press and answer", async () => {
  const t = setup([ASK], { micMode: "push" });
  await askAndFinish(t);
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().status, "Mantén pulsado para responder");
  t.controller.type("el tercero");
  assert.equal(t.view().awaitingUser, false);
});

test("ask_user with the mic off waits for typed input", async () => {
  const t = setup([ASK], { micMode: "off" });
  await askAndFinish(t);
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().awaitingUser, true);
  assert.equal(t.view().status, "Escribe tu respuesta");
});

test("a review that ends on a spoken question listens for the answer even without ask_user", async () => {
  const t = setup([
    { frames: [{ type: "delta", text: "No encontré el contrato. ¿Me dices dónde está?" }, { type: "done" }] },
    { frames: [{ type: "delta", text: "El informe está listo." }, { type: "done" }] },
  ]);
  t.ready();
  assert.equal(t.controller.state, "sleeping");
  void t.controller.review(UPDATE);
  await drainSpeech(t, 0);
  assert.equal(t.controller.state, "listening");
  assert.equal(t.view().awaitingUser, true);
  t.clock.advance(IDLE_TO_SLEEP_MS + 1);
  assert.equal(t.controller.state, "sleeping");
  const spoken = t.speaks().length;
  void t.controller.review(UPDATE);
  await drainSpeech(t, spoken);
  assert.equal(t.requests.length, 2);
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().awaitingUser, false);
});

test("ask_user speaks the question itself when the model said nothing", async () => {
  const t = setup([
    {
      frames: [{ type: "tool_call", id: "q", name: "ask_user", args: { question: "¿Cuál?" } }, { type: "done" }],
    },
  ]);
  t.ready();
  t.controller.type("ábrela");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(
    t.speaks().map((s) => s.text),
    ["¿Cuál?"],
  );
});

test("opening a task ends the turn without another hop", async () => {
  const t = setup([
    { frames: [{ type: "tool_call", id: "o", name: "open_task", args: { taskRef: "web:u:1" } }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("abre el informe");
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests.length, 1);
});

test("with the mic off the assistant is ready on synthesis alone and never opens the microphone", () => {
  const t = setup([], { micMode: "off" });
  t.tts.emit({ type: "ready", engine: "supertonic-3", backend: "webgpu", sampleRate: 44_100 });
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().status, "Escribe para hablar con Omni");
  assert.deepEqual(t.modes(), []);
  t.controller.press();
  t.controller.pttDown();
  assert.equal(t.controller.state, "sleeping");
  assert.deepEqual(t.modes(), []);
});

const UPDATE = { taskRef: "web:u:1", title: "Informe", kind: "done" as const, detail: "Tres conclusiones." };

test("a background review runs a review turn with the task update and resolves when it ends", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "El informe está listo." },
        { type: "written", id: "w", markdown: "**Informe**: tres conclusiones." },
        { type: "done" },
      ],
    },
  ]);
  t.ready();
  const outcome = t.controller.review(UPDATE);
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests[0]!.purpose, "review");
  assert.equal(t.requests[0]!.tools, true);
  const [marker, call, result] = t.requests[0]!.messages.slice(-3);
  assert.deepEqual(marker, { role: "user", content: TASK_UPDATE_MARKER }, "no task output is framed as the person");
  assert.deepEqual(
    t.requests[0]!.messages.slice(-3),
    taskUpdateMessages(UPDATE, (result as { toolCallId: string }).toolCallId),
  );
  assert.equal(call!.role, "assistant");
  assert.deepEqual(JSON.parse(result!.content), {
    ok: true,
    taskRef: "web:u:1",
    title: "Informe",
    state: "idle",
    failed: false,
    chars: 18,
    result: "Tres conclusiones.",
  });
  const long = `${"a".repeat(2_000)}${"m".repeat(1_000)}${"z".repeat(1_000)}`;
  const approval = JSON.parse(taskUpdateMessages({ ...UPDATE, kind: "approval", detail: long }, "c").at(-1)!.content);
  assert.equal(approval.state, "awaiting_approval");
  assert.equal(approval.omittedChars, 1_500);
  assert.ok(approval.result.startsWith("a".repeat(1_500)) && approval.result.endsWith("z".repeat(1_000)));
  assert.ok(approval.result.includes("[…]"), "a long result keeps its ending and marks the omitted middle");
  assert.ok(t.chimes.includes("announce"));
  assert.deepEqual(
    t.view().transcript.map((entry) => entry.text),
    ["**Informe**: tres conclusiones."],
    "the task update itself is not shown as something the person said",
  );
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(await outcome, "done");
  assert.equal(t.controller.state, "sleeping");
});

test("a review can message the task and the model judges that result in another hop", async () => {
  const t = setup([
    {
      frames: [
        {
          type: "tool_call",
          id: "m",
          name: "send_task_message",
          args: { taskRef: "web:u:1", text: "Añade Q4", when: "now" },
        },
        { type: "done" },
      ],
    },
    { frames: [{ type: "delta", text: "Le he pedido que añada Q4." }, { type: "done" }] },
  ]);
  t.ready();
  const outcome = t.controller.review(UPDATE);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.ok(t.requests.every((request) => request.purpose === "review"));
  assert.equal(t.tools[0]!.name, "send_task_message");
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(await outcome, "done");
});

test("a review waits for the conversation to be idle like an announcement", async () => {
  let release: () => void = () => undefined;
  const t = setup([
    { frames: [{ type: "delta", text: "Hola." }, { type: "done" }], hold: new Promise((r) => (release = r)) },
    { frames: [{ type: "done" }] },
  ]);
  t.ready();
  t.controller.type("hola");
  await flush();
  void t.controller.review(UPDATE);
  await flush();
  assert.equal(t.requests.length, 1, "the review is queued behind the turn");
  release();
  for (let i = 0; i < 4; i++) await flush();
  t.pcmFor(0);
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  t.clock.advance(ANNOUNCE_QUIET_MS);
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.equal(t.requests[1]!.purpose, "review");
});

test("barging in on a review interrupts it", async () => {
  let release: () => void = () => undefined;
  const t = setup([
    {
      frames: [{ type: "delta", text: "El informe está listo." }, { type: "done" }],
      hold: new Promise((r) => (release = r)),
    },
  ]);
  t.ready();
  const outcome = t.controller.review(UPDATE);
  await flush();
  t.controller.type("para");
  release();
  assert.equal(await outcome, "unheard", "nothing was heard, so the announcer still delivers the notice");
  assert.ok(t.signals[0]!.aborted);
});

test("barging in after the review was heard reports it as interrupted", async () => {
  let release: () => void = () => undefined;
  const t = setup([
    {
      frames: [
        { type: "delta", text: "El informe está listo. " },
        { type: "delta", text: "Tiene tres partes." },
        { type: "done" },
      ],
      hold: new Promise((r) => (release = r)),
    },
  ]);
  t.ready();
  const outcome = t.controller.review(UPDATE);
  for (let i = 0; i < 4; i++) await flush();
  t.pcmFor(0);
  t.playback.emit({
    type: "progress",
    utteranceId: t.speaks()[0]!.utteranceId,
    playedSamples: 1_000,
    sampleRate: 44_100,
  });
  t.controller.type("para");
  release();
  assert.equal(await outcome, "interrupted");
});

test("a failing review rejects so the announcer can fall back, without speaking an error", async () => {
  const t = setup([{ frames: [{ type: "error", reason: "over_budget" }] }]);
  t.ready();
  await assert.rejects(t.controller.review(UPDATE), /over_budget/);
  assert.deepEqual(t.chimes, ["announce"]);
  assert.deepEqual(t.speaks(), []);
});

test("queued reviews are interrupted on dispose", async () => {
  const t = setup([{ frames: [{ type: "done" }], hold: new Promise(() => undefined) }]);
  t.ready();
  t.controller.type("hola");
  const queued = t.controller.review(UPDATE);
  t.controller.dispose();
  assert.equal(await queued, "interrupted");
  assert.equal(await t.controller.review(UPDATE), "interrupted");
});

function confirmingController(
  t: ReturnType<typeof setup>,
  scripts: Script[],
  settings: Partial<VoiceSettings> = {},
  approvedActivity = false,
) {
  const executed: boolean[] = [];
  const persisted: VoiceTranscriptNote[] = [];
  const views: VoiceStageView[] = [];
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true, ...settings }),
    async *reply(request) {
      t.requests.push(structuredClone(request));
      yield* (scripts.shift() ?? { frames: [{ type: "done" }] as VoiceReplyFrame[] }).frames;
    },
    persist: async (entries) => void persisted.push(...entries),
    attachActivity: async () => undefined,
    runTool: async (call) =>
      call.name === "approve_task"
        ? {
            content: JSON.stringify({ ok: true, awaitingConfirmation: true }),
            confirm: {
              approved: true,
              title: "Correo",
              summary: "enviar el informe",
              execute: async () => {
                executed.push(true);
                return approvedActivity
                  ? {
                      content: "{}",
                      activity: { kind: "approved" as const, title: "Correo", taskRef: "web:u:9" },
                    }
                  : { content: "{}" };
              },
            },
          }
        : { content: JSON.stringify({ ok: true }), ...(call.name === "ask_user" ? { ask: true as const } : {}) },
    runningTasks: () => [],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: (view) => void views.push(view),
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  return { c, executed, persisted, views };
}

const APPROVE: Script = {
  frames: [{ type: "tool_call", id: "a1", name: "approve_task", args: { taskRef: "web:u:9" } }, { type: "done" }],
};

async function drainSpeech(t: ReturnType<typeof setup>, from: number): Promise<void> {
  for (let i = 0; i < 6; i++) await flush();
  const speaks = t.speaks().slice(from);
  for (let i = 0; i < speaks.length; i++) t.pcmFor(from + i);
  const last = speaks.at(-1);
  if (last) t.playback.emit({ type: "drained", utteranceId: last.utteranceId });
}

test("a review drops a pending approval read-back, so a later yes cannot approve the earlier task", async () => {
  const t = setup();
  const { c, executed } = confirmingController(
    t,
    [
      APPROVE,
      {
        frames: [
          { type: "delta", text: "B dejó el borrador sin enviar. ¿Le digo que lo envíe?" },
          { type: "tool_call", id: "q", name: "ask_user", args: { question: "¿Le digo que lo envíe?" } },
          { type: "done" },
        ],
      },
    ],
    { micMode: "push" },
  );
  t.ready();
  c.type("aprueba A");
  await drainSpeech(t, 0);
  assert.equal(c.state, "sleeping");
  const spoken = t.speaks().length;
  void c.review({ taskRef: "web:u:2", title: "B", kind: "done", detail: "Borrador listo." });
  t.clock.advance(IDLE_TO_SLEEP_MS);
  await drainSpeech(t, spoken);
  assert.equal(t.requests.at(-1)!.purpose, "review");
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [], "the yes about B never approves A");
  assert.equal(t.requests.at(-1)!.purpose, "reply", "the answer goes to the model");
  c.dispose();
});

test("queued reviews wait out the answer window after the assistant asks the user something", async () => {
  const t = setup([ASK, { frames: [{ type: "done" }] }], { micMode: "push" });
  await askAndFinish(t);
  assert.equal(t.view().awaitingUser, true);
  void t.controller.review(UPDATE);
  t.clock.advance(ANNOUNCE_QUIET_MS);
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests.length, 1, "the question is not talked over");
  t.clock.advance(IDLE_TO_SLEEP_MS - ANNOUNCE_QUIET_MS);
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.equal(t.requests[1]!.purpose, "review");
  assert.equal(t.view().awaitingUser, false);
});

test("a review may message only the task under review, and only once", async () => {
  const t = setup([
    {
      frames: [
        {
          type: "tool_call",
          id: "m1",
          name: "send_task_message",
          args: { taskRef: "web:u:7", text: "hazlo", when: "now" },
        },
        {
          type: "tool_call",
          id: "m2",
          name: "send_task_message",
          args: { taskRef: "web:u:1", text: "Añade Q4", when: "now" },
        },
        {
          type: "tool_call",
          id: "m3",
          name: "send_task_message",
          args: { taskRef: "web:u:1", text: "Y Q3", when: "after_run" },
        },
        { type: "done" },
      ],
    },
    { frames: [{ type: "done" }] },
  ]);
  t.ready();
  void t.controller.review(UPDATE);
  for (let i = 0; i < 8; i++) await flush();
  assert.deepEqual(
    t.tools.map((call) => call.args),
    [{ taskRef: "web:u:1", text: "Añade Q4", when: "now" }],
  );
  const results = t.requests[1]!.messages.filter((message) => message.role === "tool").slice(-3);
  assert.deepEqual(
    results.map((message) => JSON.parse(message.content).error ?? "sent"),
    ["not_the_reviewed_task", "sent", "one_message_per_review"],
  );
});

test("an approval read-back, the answer and the outcome are written and persisted", async () => {
  const t = setup();
  const { c, executed, persisted, views } = confirmingController(t, [APPROVE]);
  t.ready();
  c.type("aprueba el correo");
  for (let i = 0; i < 4; i++) await flush();
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [true]);
  const shown = views.at(-1)!.transcript.map(({ role, text }) => `${role}: ${text}`);
  assert.deepEqual(shown, [
    "user: aprueba el correo",
    "assistant: Correo: enviar el informe. ¿Lo apruebo? Di sí o no.",
    "user: sí",
    "assistant: Aprobado.",
  ]);
  assert.deepEqual(persisted, [
    { role: "assistant", text: "Correo: enviar el informe. ¿Lo apruebo? Di sí o no." },
    { role: "user", text: "sí" },
    { role: "assistant", text: "Aprobado." },
  ]);
  c.dispose();
});

test("reloading the transcript keeps the ids of entries already on screen", async () => {
  const t = setup([{ frames: [{ type: "done" }] }]);
  t.ready();
  t.controller.type("hola");
  await flush();
  const local = t.view().transcript[0]!;
  assert.match(local.id, /^local-/);
  t.controller.setTranscript([
    { id: "old", role: "assistant", text: "antes", at: 1 },
    { id: "srv", role: "user", text: "hola", at: 2 },
  ]);
  assert.deepEqual(
    t.view().transcript.map((entry) => entry.id),
    ["old", local.id],
  );
});

test("speech from consecutive hops is joined with a space", async () => {
  const t = setup([
    {
      frames: [
        { type: "delta", text: "Lo miro." },
        { type: "tool_call", id: "c", name: "check_tasks", args: {} },
        { type: "done" },
      ],
    },
    { frames: [{ type: "delta", text: "Hay una tarea." }, { type: "done" }] },
  ]);
  t.ready();
  t.controller.type("qué hay");
  for (let i = 0; i < 6; i++) await flush();
  t.pcmFor(0);
  assert.equal(t.view().captions.agent!.text, "Lo miro. Hay una tarea.");
});

test("the view says the assistant is working while a turn or a tool is in flight, and clears when it ends", async () => {
  let release = () => undefined as void;
  const t = setup([
    {
      frames: [
        {
          type: "tool_call",
          id: "c1",
          name: "delegate_task",
          args: { instruction: "x", title: "Revisar conversaciones" },
        },
        { type: "done" },
      ],
    },
    { frames: [{ type: "delta", text: "En marcha." }, { type: "done" }], hold: new Promise((r) => (release = r)) },
  ]);
  t.ready();
  t.controller.type("mira mis conversaciones");
  assert.deepEqual(t.view().work, { text: "Pensando…", taskRef: null, busy: true });
  for (let i = 0; i < 6; i++) await flush();
  assert.ok(
    t.views.some((view) => view.work?.text === "Iniciando: Revisar conversaciones…"),
    "a running delegate_task names the task it starts",
  );
  assert.equal(t.view().work?.busy, true);
  release();
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(t.requests.length, 2);
  assert.deepEqual(
    t.view().work,
    { text: "Pensando…", taskRef: null, busy: true },
    "the line keeps thinking after the reply stream ends until its audio starts",
  );
  t.pcmFor(0);
  assert.equal(t.view().work?.text, "Hablando");
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.view().work, null);
});

test("voice-started background tasks keep the working status beside the push-to-talk hint until they finish", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  assert.equal(t.view().work, null);
  t.background.push({ taskRef: "web:u:voice:1", title: "Revisar conversaciones", state: "working" });
  t.controller.tasksChanged();
  assert.deepEqual(t.view().work, {
    text: "Trabajando: Revisar conversaciones…",
    taskRef: "web:u:voice:1",
    busy: true,
  });
  assert.equal(t.view().status, "Mantén pulsada la barra espaciadora o el orbe para hablar");
  t.background.push({ taskRef: "web:u:voice:2", title: "Informe", state: "working" });
  t.controller.tasksChanged();
  assert.equal(t.view().work?.text, "Trabajando en 2 tareas: Revisar conversaciones…");
  t.background.splice(0, 2, { taskRef: "web:u:voice:2", title: "Informe", state: "awaiting_approval" });
  t.controller.tasksChanged();
  assert.deepEqual(t.view().work, { text: "Necesita tu aprobación: Informe", taskRef: "web:u:voice:2", busy: false });
  t.background.length = 0;
  t.controller.tasksChanged();
  assert.equal(t.view().work, null);
});

test("the working status speaks the chosen language", () => {
  const t = setup([], { language: "en" });
  t.ready();
  t.background.push({ taskRef: "web:u:voice:1", title: "Report", state: "working" });
  t.controller.tasksChanged();
  assert.equal(t.view().work?.text, "Working: Report…");
  t.background.push({ taskRef: "web:u:voice:2", title: "Mail", state: "working" });
  t.controller.tasksChanged();
  assert.equal(t.view().work?.text, "Working on 2 tasks: Report…");
});

test("the status line follows the turn: listening, heard with the words, thinking, then speaking", async () => {
  let release = () => undefined as void;
  const t = setup(
    [
      {
        frames: [{ type: "delta", text: "Tienes dos." }, { type: "text_end" }, { type: "done" }],
        hold: new Promise((r) => (release = r)),
      },
    ],
    { micMode: "push" },
  );
  t.ready();
  t.controller.pttDown();
  t.clock.advance(PTT_MIN_MS);
  assert.deepEqual(t.view().work, { text: "Escuchando…", taskRef: null, busy: false });
  t.speech.emit({ type: "speech-start" });
  assert.equal(t.view().work?.text, "Escuchando…");
  t.controller.pttUp();
  assert.equal(t.view().work?.text, "Escuchado", "the gap while the words are transcribed is not empty");
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  assert.equal(t.view().work?.text, "Escuchado");
  t.transcript("¿cuántas tareas tengo?");
  assert.equal(t.view().work?.text, "Escuchado: «¿cuántas tareas tengo?»");
  t.clock.advance(HEARD_MS);
  assert.equal(t.view().work?.text, "Pensando…");
  for (let i = 0; i < 4; i++) await flush();
  t.pcmFor(0);
  assert.equal(t.view().work?.text, "Hablando");
  release();
  for (let i = 0; i < 4; i++) await flush();
  t.playback.emit({ type: "drained", utteranceId: t.speaks()[0]!.utteranceId });
  assert.equal(t.view().work, null);
});

test("a running task or a pending approval keeps the line and its link through a whole turn", async () => {
  let release = () => undefined as void;
  const t = setup(
    [
      {
        frames: [{ type: "delta", text: "Sigue en marcha." }, { type: "text_end" }, { type: "done" }],
        hold: new Promise((r) => (release = r)),
      },
    ],
    { micMode: "push" },
  );
  t.ready();
  t.background.push({ taskRef: "web:u:voice:1", title: "Informe", state: "working" });
  t.controller.tasksChanged();
  const task = { text: "Trabajando: Informe…", taskRef: "web:u:voice:1", busy: true };
  assert.deepEqual(t.view().work, task);
  t.controller.pttDown();
  t.clock.advance(PTT_MIN_MS);
  t.speech.emit({ type: "speech-start" });
  assert.deepEqual(t.view().work, task, "listening does not hide the running task");
  t.controller.pttUp();
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  t.transcript("¿cómo va?");
  assert.deepEqual(t.view().work, task);
  t.background.splice(0, 1, { taskRef: "web:u:voice:1", title: "Informe", state: "awaiting_approval" });
  t.controller.tasksChanged();
  for (let i = 0; i < 4; i++) await flush();
  t.pcmFor(0);
  assert.equal(t.controller.state, "speaking");
  assert.deepEqual(t.view().work, { text: "Necesita tu aprobación: Informe", taskRef: "web:u:voice:1", busy: true });
  release();
  for (let i = 0; i < 4; i++) await flush();
});

test("in open mic the line says listening while the user talks and heard once the speech ends", () => {
  const t = setup([], { language: "en" });
  t.ready();
  t.transcript("Oye Omni", "wake");
  assert.equal(t.controller.state, "listening");
  assert.equal(t.view().work, null);
  t.speech.emit({ type: "speech-start" });
  assert.equal(t.view().work?.text, "Listening…");
  t.speech.emit({ type: "speech-end", segmentId: 2, durationMs: 800, purpose: "utterance" });
  assert.equal(t.view().work?.text, "Heard");
  t.transcript("what is on my list", "utterance", 2);
  assert.equal(t.view().work?.text, "Heard: “what is on my list”");
});

test("typed text goes straight to thinking without a heard line", () => {
  const t = setup([{ frames: [{ type: "done" }], hold: new Promise(() => undefined) }]);
  t.ready();
  t.controller.type("hola");
  assert.equal(t.view().work?.text, "Pensando…");
});

test("activity from server and client tools lands under the written message of the turn and is persisted", async () => {
  const t = setup([
    {
      frames: [
        { type: "activity", activity: { kind: "memory_saved" } },
        { type: "written", id: "w1", markdown: "Lo apunto y creo la tarea." },
        { type: "tool_call", id: "d1", name: "delegate_task", args: { instruction: "x", title: "Informe" } },
        { type: "done" },
      ],
    },
    {
      frames: [
        { type: "activity", activity: { kind: "conversations_read", count: 1, taskRef: "s1" } },
        { type: "activity", activity: { kind: "conversations_read", count: 2 } },
        { type: "done" },
      ],
    },
  ]);
  t.outcomes.delegate_task = { kind: "task_created", title: "Informe", taskRef: "web:u:voice:1" };
  t.ready();
  t.controller.type("apunta que me gusta el té y prepara el informe");
  for (let i = 0; i < 8; i++) await flush();
  const written = t.view().transcript.find((entry) => entry.id === "w1")!;
  assert.deepEqual(written.activity, [
    { kind: "memory_saved" },
    { kind: "task_created", title: "Informe", taskRef: "web:u:voice:1" },
    { kind: "conversations_read", count: 2 },
  ]);
  assert.deepEqual(
    t.attached,
    [{ entryId: "w1", activity: [{ kind: "task_created", title: "Informe", taskRef: "web:u:voice:1" }] }],
    "only the client's own activity is attached; the server already stored what it streamed",
  );
  assert.equal(t.requests[0]!.entry, undefined);
  assert.equal(t.requests[1]!.entry, "w1", "later hops tell the server which entry the turn writes under");
  assert.equal(
    t.persisted.some((note) => note.activity),
    false,
    "activity on a server-written message is attached, never appended",
  );
});

test("activity of a turn that wrote nothing is kept on its own assistant entry", async () => {
  const t = setup([
    {
      frames: [
        {
          type: "tool_call",
          id: "s1",
          name: "send_task_message",
          args: { taskRef: "web:u:1", text: "sigue", when: "after_run" },
        },
        { type: "done" },
      ],
    },
    { frames: [{ type: "done" }] },
  ]);
  t.outcomes.send_task_message = { kind: "message_sent", title: "Informe", taskRef: "web:u:1" };
  t.ready();
  t.controller.type("dile que siga");
  for (let i = 0; i < 8; i++) await flush();
  const activity = [{ kind: "message_sent", title: "Informe", taskRef: "web:u:1" }];
  assert.deepEqual(t.view().transcript.at(-1), {
    ...t.view().transcript.at(-1)!,
    role: "assistant",
    text: "",
    activity,
  });
  assert.deepEqual(t.persisted.at(-1), { role: "assistant", text: "", activity });
  assert.deepEqual(t.attached, []);
});

test("an approval said yes to carries its activity on the written outcome", async () => {
  const t = setup();
  const { c, persisted } = confirmingController(t, [APPROVE], {}, true);
  t.ready();
  c.type("aprueba el correo");
  for (let i = 0; i < 4; i++) await flush();
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(persisted.at(-1), {
    role: "assistant",
    text: "Aprobado.",
    activity: [{ kind: "approved", title: "Correo", taskRef: "web:u:9" }],
  });
  c.dispose();
});

test("a refresh that has not caught up keeps the chips already shown on an entry", async () => {
  const t = setup([
    {
      frames: [
        { type: "written", id: "w1", markdown: "Hecho." },
        { type: "tool_call", id: "d1", name: "delegate_task", args: { instruction: "x", title: "Informe" } },
        { type: "done" },
      ],
    },
    { frames: [{ type: "done" }] },
  ]);
  t.outcomes.delegate_task = { kind: "task_created", title: "Informe", taskRef: "web:u:voice:1" };
  t.ready();
  t.controller.type("prepara el informe");
  for (let i = 0; i < 8; i++) await flush();
  t.controller.setTranscript([
    { id: "u1", role: "user", text: "prepara el informe", at: 1 },
    { id: "w1", role: "assistant", text: "Hecho.", at: 2, activity: [{ kind: "memory_saved" }] },
  ]);
  assert.deepEqual(t.view().transcript.find((entry) => entry.id === "w1")!.activity, [
    { kind: "task_created", title: "Informe", taskRef: "web:u:voice:1" },
    { kind: "memory_saved" },
  ]);
});

test("client activity that cannot attach to its entry is kept on an entry of its own", async () => {
  const t = setup([
    {
      frames: [
        { type: "written", id: "unsaved", markdown: "Hecho." },
        { type: "tool_call", id: "d1", name: "delegate_task", args: { instruction: "x", title: "Informe" } },
        { type: "done" },
      ],
    },
    { frames: [{ type: "done" }] },
  ]);
  const activity = { kind: "task_created" as const, title: "Informe", taskRef: "web:u:voice:1" };
  t.outcomes.delegate_task = activity;
  t.ready();
  t.controller.type("prepara el informe");
  for (let i = 0; i < 8; i++) await flush();
  assert.deepEqual(t.persisted.at(-1), { role: "assistant", text: "", activity: [activity] });
});

test("a task that cannot be opened yet says so on the status line", () => {
  const t = setup();
  t.ready();
  t.controller.taskUnavailable();
  assert.equal(t.view().status, "Esa conversación aún no está disponible.");
});

test("merged activity keeps one conversations chip, drops repeats and stays bounded", () => {
  const merged = mergeActivity(
    [{ kind: "conversations_read", count: 3 }, { kind: "memory_saved" }],
    [{ kind: "memory_saved" }, { kind: "conversations_read", count: 4 }],
  );
  assert.deepEqual(merged, [{ kind: "memory_saved" }, { kind: "conversations_read", count: 4 }]);
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: "task_created" as const, title: `T${i}` }));
  assert.equal(mergeActivity([], many).length, 8);
});

test("a task held by security gets its own status line, ahead of work in progress, and opens the task", () => {
  const t = setup([], { micMode: "push" });
  t.ready();
  t.background.push(
    { taskRef: "web:u:voice:1", title: "Informe", state: "working" },
    { taskRef: "web:u:voice:2", title: "Buscar en Gmail", state: "held" },
  );
  t.controller.tasksChanged();
  assert.deepEqual(t.view().work, {
    text: "Retenido por seguridad: Buscar en Gmail",
    taskRef: "web:u:voice:2",
    busy: true,
  });
  t.background.splice(0, 1);
  t.controller.tasksChanged();
  assert.deepEqual(
    t.view().work,
    { text: "Retenido por seguridad: Buscar en Gmail", taskRef: "web:u:voice:2", busy: false },
    "a held task is not working, so the line never says Trabajando",
  );
});

test("the held status line speaks English too", () => {
  const t = setup([], { language: "en" });
  t.ready();
  t.background.push({ taskRef: "web:u:voice:2", title: "Search Gmail", state: "held" });
  t.controller.tasksChanged();
  assert.equal(t.view().work?.text, "Held by security: Search Gmail");
});

test("the current voice turn takes precedence over a background security hold", () => {
  const t = setup();
  t.ready();
  t.background.push({ taskRef: "web:u:voice:2", title: "Buscar en Gmail", state: "held" });
  t.controller.tasksChanged();
  assert.equal(t.view().work?.taskRef, "web:u:voice:2");
  t.controller.type("hola");
  assert.equal(t.view().work?.taskRef, null);
  assert.doesNotMatch(t.view().work?.text ?? "", /Retenido por seguridad/);
});

test("an announcement with a written note is spoken and also written to the voice chat", () => {
  const t = setup();
  t.ready();
  t.controller.announce("La tarea «Gmail» está en pausa.", "**Retenido por seguridad:** Gmail");
  assert.deepEqual(t.chimes, ["announce"]);
  assert.deepEqual(
    t.view().transcript.map(({ role, text }) => `${role}: ${text}`),
    ["assistant: **Retenido por seguridad:** Gmail"],
  );
  assert.deepEqual(t.persisted, [{ role: "assistant", text: "**Retenido por seguridad:** Gmail" }]);
  t.controller.announce("Listo: Informe.");
  assert.equal(t.view().transcript.length, 1, "a plain announcement is only spoken");
});

function holdController(t: ReturnType<typeof setup>, scripts: Script[], fails = false) {
  const executed: boolean[] = [];
  const views: VoiceStageView[] = [];
  const persisted: VoiceTranscriptNote[] = [];
  t.controller.dispose();
  const c = createVoiceController({
    speech: t.speech,
    tts: t.tts,
    playback: t.playback,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    async *reply(request) {
      t.requests.push(structuredClone(request));
      yield* (scripts.shift() ?? { frames: [{ type: "done" }] as VoiceReplyFrame[] }).frames;
    },
    persist: async (entries) => void persisted.push(...entries),
    attachActivity: async () => undefined,
    runTool: async (call) => {
      t.tools.push(call);
      if (call.name !== "approve_task" && call.name !== "reject_task") return { content: JSON.stringify({ ok: true }) };
      const approved = call.name === "approve_task";
      return {
        content: JSON.stringify({ ok: true, awaitingConfirmation: true }),
        confirm: {
          approved,
          title: "Buscar en Gmail",
          summary: "exfiltración de datos",
          hold: { source: "output of a command", category: "exfiltración de datos" },
          execute: async () => {
            executed.push(approved);
            if (fails) return { content: JSON.stringify({ ok: false, error: "not_found" }), isError: true };
            return {
              content: "{}",
              activity: {
                kind: approved ? ("allowed" as const) : ("kept_blocked" as const),
                title: "Buscar en Gmail",
                taskRef: "web:u:voice:2",
              },
            };
          },
        },
      };
    },
    runningTasks: () => [{ taskRef: "web:u:voice:2", title: "Buscar en Gmail", state: "held" }],
    backgroundTasks: () => [],
    chime: () => undefined,
    setMuted: () => undefined,
    render: (view) => void views.push(view),
    onFatal: () => undefined,
    now: t.clock.now,
    timers: t.clock.timers,
  });
  return { c, executed, views, persisted };
}

const RELEASE: Script = {
  frames: [{ type: "tool_call", id: "h1", name: "approve_task", args: { taskRef: "web:u:voice:2" } }, { type: "done" }],
};
const KEEP: Script = {
  frames: [{ type: "tool_call", id: "h2", name: "reject_task", args: { taskRef: "web:u:voice:2" } }, { type: "done" }],
};

test("continuing a held task by voice reads back the task and category, and releases only on the user's yes", async () => {
  const t = setup();
  const { c, executed, views } = holdController(t, [RELEASE]);
  t.ready();
  c.type("continúa");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [], "the model's call alone never releases");
  assert.equal(t.requests[0]!.context?.runningTasks[0]!.state, "held");
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [true]);
  const last = views.at(-1)!.transcript;
  assert.deepEqual(
    last.map(({ role, text }) => `${role}: ${text}`),
    [
      "user: continúa",
      "assistant: Buscar en Gmail: el control de seguridad retuvo un resultado por posible exfiltración de datos. ¿Lo permito una vez? Di sí o no.",
      "user: sí",
      "assistant: Permitido. La tarea continúa.",
    ],
  );
  assert.deepEqual(last.at(-1)!.activity, [{ kind: "allowed", title: "Buscar en Gmail", taskRef: "web:u:voice:2" }]);
  c.dispose();
});

test("keeping a held task blocked by voice follows the same confirmation and leaves a Bloqueado chip", async () => {
  const t = setup();
  const { c, executed, views } = holdController(t, [KEEP]);
  t.ready();
  c.type("no, mantenlo bloqueado");
  for (let i = 0; i < 4; i++) await flush();
  assert.match(views.at(-1)!.transcript.at(-1)!.text, /¿Lo mantengo bloqueado\? Di sí o no\.$/);
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [false]);
  const last = views.at(-1)!.transcript.at(-1)!;
  assert.equal(last.text, "Sigue bloqueado.");
  assert.deepEqual(last.activity, [{ kind: "kept_blocked", title: "Buscar en Gmail", taskRef: "web:u:voice:2" }]);
  c.dispose();
});

test("answering a keep-blocked read-back with permítelo cancels it instead of keeping the content blocked", async () => {
  const t = setup();
  const { c, executed, views } = holdController(t, [KEEP]);
  t.ready();
  c.type("mantenlo bloqueado");
  for (let i = 0; i < 4; i++) await flush();
  assert.match(views.at(-1)!.transcript.at(-1)!.text, /¿Lo mantengo bloqueado\? Di sí o no\.$/);
  c.type("permítelo");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, []);
  c.dispose();
});

test("a release the server refuses points the user to the card", async () => {
  const t = setup();
  const { c, executed, views } = holdController(t, [RELEASE], true);
  t.ready();
  c.type("permítelo");
  for (let i = 0; i < 4; i++) await flush();
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [true]);
  const last = views.at(-1)!.transcript.at(-1)!;
  assert.equal(last.text, "No puedo decidirlo desde aquí. Abre la tarea y decide en la tarjeta.");
  assert.equal(last.activity, undefined);
  c.dispose();
});

test("a review turn can never approve, release or keep blocked, even if the model calls the tool", async () => {
  const t = setup();
  const { c, executed } = holdController(t, [
    {
      frames: [
        { type: "tool_call", id: "r1", name: "approve_task", args: { taskRef: "web:u:voice:2" } },
        { type: "tool_call", id: "r2", name: "reject_task", args: { taskRef: "web:u:voice:2" } },
        { type: "done" },
      ],
    },
  ]);
  t.ready();
  void c.review({ taskRef: "web:u:1", title: "Informe", kind: "done", detail: "Listo." });
  for (let i = 0; i < 8; i++) await flush();
  assert.deepEqual(t.tools, [], "the tools never ran");
  c.type("sí");
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(executed, [], "a later yes has nothing to confirm");
  const refused = t.requests[1]!.messages.filter((message) => message.role === "tool").slice(-2);
  assert.deepEqual(
    refused.map((message) => JSON.parse(message.content).error),
    ["user_turn_only", "user_turn_only"],
  );
  c.dispose();
});

test("a push-to-talk capture with no speech says it did not hear, and a silent one blames the microphone", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.controller.press();
  t.speech.emit({ type: "speech-misfire" });
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().status, "No te he oído. Inténtalo de nuevo.");
  t.controller.press();
  assert.equal(t.view().status, "");
  t.controller.press();
  t.speech.emit({ type: "speech-misfire", silent: true });
  assert.equal(
    t.view().status,
    "No llega sonido del micrófono. Comprueba que esté conectado y que otra app no lo esté usando.",
  );
});

test("a push-to-talk capture that transcribes to nothing says it did not hear", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 800, purpose: "utterance" });
  t.transcript("  ");
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().status, "No te he oído. Inténtalo de nuevo.");
  assert.equal(t.requests.length, 0);
});

test("a muted, lost or blocked microphone shows on the status line ahead of other errors, and pressing reconnects it", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.controller.press();
  t.speech.emit({ type: "speech-misfire" });
  assert.equal(t.view().status, "No te he oído. Inténtalo de nuevo.");
  t.mic.health = "silent";
  t.controller.microphoneChanged();
  assert.equal(
    t.view().status,
    "No llega sonido del micrófono. Comprueba que esté conectado y que otra app no lo esté usando.",
  );
  t.mic.health = "lost";
  t.controller.microphoneChanged();
  assert.equal(t.view().status, "Se ha perdido el micrófono. Pulsa para reconectarlo.");
  const before = t.mic.reconnects;
  t.controller.press();
  assert.equal(t.mic.reconnects, before + 1);
  assert.equal(t.mic.forced.at(-1), false);
  t.controller.press();
  t.speech.emit({ type: "speech-misfire" });
  t.mic.health = "blocked";
  t.controller.microphoneChanged();
  assert.equal(t.view().status, "El navegador ha bloqueado el micrófono. Permítelo en los ajustes del sitio.");
  t.mic.health = "live";
  t.controller.microphoneChanged();
  assert.equal(t.view().status, "No te he oído. Inténtalo de nuevo.");
});

test("in open mode, waking a lost microphone by pressing reconnects it", () => {
  const t = setup();
  t.ready();
  t.mic.health = "lost";
  t.controller.microphoneChanged();
  assert.equal(t.view().status, "Se ha perdido el micrófono. Pulsa para reconectarlo.");
  t.controller.press();
  assert.equal(t.mic.reconnects, 1);
});

test("a failed transcription says so instead of blaming the user, and a second failure restarts speech", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  const fail = (segmentId: number) => {
    t.controller.press();
    t.speech.emit({ type: "speech-start" });
    t.controller.press();
    t.speech.emit({ type: "speech-end", segmentId, durationMs: 900, purpose: "utterance" });
    t.speech.emit({
      type: "transcript",
      segmentId,
      purpose: "utterance",
      text: "",
      language: "es",
      ms: 0,
      failed: true,
    });
  };
  fail(1);
  assert.equal(t.controller.state, "sleeping");
  assert.equal(t.view().status, "No he podido transcribir eso. Inténtalo de nuevo.");
  assert.equal(t.chimes.at(-1), "error");
  assert.equal(t.mic.stalls, 0);
  fail(2);
  assert.equal(t.mic.stalls, 1);
  assert.equal(t.requests.length, 0);
});

test("a successful transcription resets the failure count", async () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.speech.emit({ type: "transcript", segmentId: 1, purpose: "wake", text: "", language: "es", ms: 0, failed: true });
  t.transcript("algo", "wake", 2);
  t.speech.emit({ type: "transcript", segmentId: 3, purpose: "wake", text: "", language: "es", ms: 0, failed: true });
  assert.equal(t.mic.stalls, 0);
});

test("a capture that never comes back from the speech worker restarts speech after the stall limit", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.controller.press();
  t.clock.advance(SPEECH_STALL_MS - 1);
  assert.equal(t.mic.stalls, 0);
  t.clock.advance(1);
  assert.equal(t.mic.stalls, 1);
});

test("a segment whose transcript never arrives restarts speech, but one that answers in time does not", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  t.clock.advance(SPEECH_STALL_MS / 2);
  t.transcript("  ", "utterance", 1);
  t.clock.advance(SPEECH_STALL_MS);
  assert.equal(t.mic.stalls, 0);
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  t.speech.emit({ type: "speech-end", segmentId: 2, durationMs: 900, purpose: "utterance" });
  t.clock.advance(SPEECH_STALL_MS);
  assert.equal(t.mic.stalls, 1);
});

test("a silent capture forces the next press to re-acquire the microphone", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.controller.press();
  t.speech.emit({ type: "speech-misfire", silent: true });
  t.controller.press();
  assert.equal(t.mic.forced.at(-1), true);
  t.controller.press();
  t.speech.emit({ type: "speech-misfire" });
  t.controller.press();
  assert.equal(t.mic.forced.at(-1), false);
});

test("retrying while the speech worker is stuck does not postpone the restart, and slow answers keep it waiting", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.controller.press();
  t.clock.advance(SPEECH_STALL_MS / 2);
  t.controller.press();
  t.controller.press();
  t.clock.advance(SPEECH_STALL_MS / 2);
  assert.equal(t.mic.stalls, 1);

  const u = setup([], { micMode: "push", pttStyle: "toggle" });
  u.ready();
  u.controller.press();
  u.speech.emit({ type: "speech-start" });
  u.controller.press();
  u.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  u.clock.advance(SPEECH_STALL_MS - 1);
  u.transcript("  ", "utterance", 1);
  u.controller.press();
  u.speech.emit({ type: "speech-start" });
  u.controller.press();
  u.speech.emit({ type: "speech-end", segmentId: 2, durationMs: 900, purpose: "utterance" });
  u.clock.advance(SPEECH_STALL_MS - 1);
  assert.equal(u.mic.stalls, 0);
});

test("retries the speech detector answers do not postpone the restart while a transcription is stuck", () => {
  const t = setup([], { micMode: "push", pttStyle: "toggle" });
  t.ready();
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "utterance" });
  t.clock.advance(SPEECH_STALL_MS / 3);
  t.controller.press();
  t.controller.press();
  t.speech.emit({ type: "speech-misfire" });
  t.clock.advance(SPEECH_STALL_MS / 3);
  t.controller.press();
  t.speech.emit({ type: "speech-start" });
  t.controller.press();
  t.speech.emit({ type: "speech-end", segmentId: 2, durationMs: 900, purpose: "utterance" });
  t.clock.advance(SPEECH_STALL_MS / 3);
  assert.equal(t.mic.stalls, 1);
});

test("open-mode noise does not postpone the restart while a transcription is stuck", () => {
  const t = setup();
  t.ready();
  t.speech.emit({ type: "speech-end", segmentId: 1, durationMs: 900, purpose: "wake" });
  for (let i = 0; i < 3; i++) {
    t.clock.advance(SPEECH_STALL_MS / 4);
    t.speech.emit({ type: "speech-misfire" });
  }
  t.clock.advance(SPEECH_STALL_MS / 4);
  assert.equal(t.mic.stalls, 1);
});
