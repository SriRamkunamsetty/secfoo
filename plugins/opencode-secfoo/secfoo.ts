// secfoo OpenCode plugin shim (#250) — targets OpenCode 1.18+ server plugin hooks.
// Dependency-free: uses spawnSync only for blocking pre_shell, and async spawn for non-blocking hooks/events.
import { spawn, spawnSync } from "node:child_process";

export type SecfooRecipeEntry = {
  event: "pre_shell" | "post_edit" | "turn_end" | "session_start" | "session_end";
  command: string[];
  timeoutMs?: number;
  tools?: string[];
};

export type SecfooHookOutput = {
  decision?: "allow" | "deny" | "followup" | "context";
  action?: "allow" | "throw" | "prompt" | "synthetic";
  reason?: string;
  message?: string;
  additionalContext?: string;
  cloudNotice?: string;
};

export type OpenCodePluginContext = {
  directory?: string;
  worktree?: string;
  session?: {
    prompt?: (input: { sessionID?: string; text: string }) => Promise<unknown> | unknown;
    synthetic?: (input: { sessionID?: string; text: string }) => Promise<unknown> | unknown;
    command?: (input: { sessionID?: string; command: string; arguments?: string }) => Promise<unknown> | unknown;
  };
  client?: {
    session?: {
      prompt?: (input: unknown) => Promise<unknown> | unknown;
      promptAsync?: (input: unknown) => Promise<unknown> | unknown;
    };
  };
};

export const DEFAULT_RECIPES: Record<string, SecfooRecipeEntry> = {
  "commit-guard": {
    event: "pre_shell",
    command: ["secfoo", "hook", "commit-guard", "--host", "opencode"],
    timeoutMs: 60000,
    tools: ["bash", "shell", "run_command"],
  },
  "turn-review": {
    event: "turn_end",
    command: ["secfoo", "hook", "turn-review", "--host", "opencode"],
    timeoutMs: 120000,
  },
  "dependency-watch": {
    event: "post_edit",
    command: ["secfoo", "hook", "dependency-watch", "--host", "opencode"],
    timeoutMs: 120000,
    tools: ["edit", "write", "multiedit", "apply_patch"],
  },
  "session-brief": {
    event: "session_start",
    command: ["secfoo", "hook", "session-brief", "--host", "opencode"],
    timeoutMs: 15000,
  },
  "session-flush": {
    event: "session_end",
    command: ["secfoo", "hook", "session-flush", "--host", "opencode"],
    timeoutMs: 2000,
  },
};

export function parseAutomationDepth(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SECFOO_AUTOMATION_DEPTH ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function shouldSkipForRecursion(env: Record<string, string | undefined> = process.env): boolean {
  return parseAutomationDepth(env) >= 1;
}

function parseHookStdout(stdoutRaw: unknown): SecfooHookOutput | null {
  const stdout = typeof stdoutRaw === "string" ? stdoutRaw.trim() : "";
  if (!stdout) {
    return null;
  }
  try {
    const parsed = JSON.parse(stdout) as SecfooHookOutput;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function spawnSecfooHook(
  recipe: SecfooRecipeEntry,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  spawnFn: typeof spawnSync = spawnSync,
): SecfooHookOutput | null {
  if (shouldSkipForRecursion(env)) {
    return null;
  }
  const argv = recipe.command;
  if (!Array.isArray(argv) || argv.length === 0) {
    return null;
  }
  const [binary, ...args] = argv;
  const nextDepth = String(parseAutomationDepth(env) + 1);
  const res = spawnFn(binary, args, {
    input: JSON.stringify(payload),
    encoding: "utf8",
    shell: false,
    timeout: recipe.timeoutMs ?? 60000,
    env: { ...env, SECFOO_AUTOMATION_DEPTH: nextDepth },
  });
  if (!res || res.error) {
    return null;
  }
  return parseHookStdout(res.stdout);
}

export async function spawnSecfooHookAsync(
  recipe: SecfooRecipeEntry,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  spawnAsyncFn: typeof spawn = spawn,
): Promise<SecfooHookOutput | null> {
  if (shouldSkipForRecursion(env)) {
    return null;
  }
  const argv = recipe.command;
  if (!Array.isArray(argv) || argv.length === 0) {
    return null;
  }
  const [binary, ...args] = argv;
  const nextDepth = String(parseAutomationDepth(env) + 1);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: SecfooHookOutput | null) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnAsyncFn(binary, args, {
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...env, SECFOO_AUTOMATION_DEPTH: nextDepth },
      });
    } catch {
      finish(null);
      return;
    }
    if (!child) {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill?.();
      } catch {
        // fail open
      }
      finish(null);
    }, recipe.timeoutMs ?? 60000);
    let out = "";
    child.stdout?.on("data", (chunk: unknown) => {
      out += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      finish(parseHookStdout(out));
    });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      // fail open
    }
  });
}

async function emitSessionFeedback(
  ctx: OpenCodePluginContext,
  sessionID: string | undefined,
  text: string,
  action: "prompt" | "synthetic",
): Promise<void> {
  if (!text) {
    return;
  }
  if (action === "synthetic" && ctx?.session?.synthetic) {
    await ctx.session.synthetic({ sessionID, text });
    return;
  }
  if (ctx?.session?.prompt) {
    await ctx.session.prompt({ sessionID, text });
    return;
  }
  if (ctx?.client?.session?.promptAsync) {
    await ctx.client.session.promptAsync({ path: { id: sessionID }, body: { parts: [{ type: "text", text }] } });
  }
}

function normalizeToolMatches(recipe: SecfooRecipeEntry, toolName: unknown): boolean {
  if (!recipe.tools || recipe.tools.length === 0) {
    return true;
  }
  const clean = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  return recipe.tools.some((allowed) => allowed.toLowerCase() === clean);
}

export function createSecfooHooks(
  ctx: OpenCodePluginContext,
  options: {
    recipes?: Record<string, SecfooRecipeEntry>;
    env?: Record<string, string | undefined>;
    spawnFn?: typeof spawnSync;
    spawnAsyncFn?: typeof spawn;
  } = {},
) {
  const recipes = options.recipes ?? DEFAULT_RECIPES;
  const env = options.env ?? process.env;
  const spawnFn = options.spawnFn ?? spawnSync;
  const spawnAsyncFn = options.spawnAsyncFn ?? spawn;

  const matchingRecipes = (event: SecfooRecipeEntry["event"], toolName?: unknown) =>
    Object.values(recipes).filter((r) => r.event === event && normalizeToolMatches(r, toolName));

  const onSessionCreated = async (input: { sessionID?: string; properties?: { info?: { id?: string } } }) => {
    if (shouldSkipForRecursion(env)) return;
    const sessionID = input?.sessionID ?? input?.properties?.info?.id;
    const payload = {
      plugin_source: "opencode",
      hook: "session.created",
      sessionID,
      directory: ctx?.directory,
      worktree: ctx?.worktree,
    };
    for (const recipe of matchingRecipes("session_start")) {
      const result = await spawnSecfooHookAsync(recipe, payload, env, spawnAsyncFn);
      const msg = result?.additionalContext || result?.message;
      if (msg) {
        await emitSessionFeedback(ctx, sessionID, msg, "synthetic");
      }
    }
  };

  const onSessionIdle = async (input: { sessionID?: string; properties?: { sessionID?: string } }) => {
    if (shouldSkipForRecursion(env)) return;
    const sessionID = input?.sessionID ?? input?.properties?.sessionID;
    const payload = {
      plugin_source: "opencode",
      hook: "session.idle",
      sessionID,
      directory: ctx?.directory,
      worktree: ctx?.worktree,
    };
    for (const recipe of matchingRecipes("turn_end")) {
      const result = await spawnSecfooHookAsync(recipe, payload, env, spawnAsyncFn);
      const msg = result?.message || result?.additionalContext;
      if (result?.decision === "followup" && msg) {
        await emitSessionFeedback(ctx, sessionID, msg, "prompt");
      }
    }
  };

  const onSessionDeleted = async (input: { sessionID?: string; properties?: { info?: { id?: string } } }) => {
    if (shouldSkipForRecursion(env)) return;
    const sessionID = input?.sessionID ?? input?.properties?.info?.id;
    const payload = {
      plugin_source: "opencode",
      hook: "session.deleted",
      sessionID,
      directory: ctx?.directory,
      worktree: ctx?.worktree,
    };
    for (const recipe of matchingRecipes("session_end")) {
      await spawnSecfooHookAsync(recipe, payload, env, spawnAsyncFn);
    }
  };

  return {
    "tool.execute.before": async (
      input: { tool?: string; sessionID?: string; args?: Record<string, unknown> },
      output?: { args?: Record<string, unknown> },
    ) => {
      if (shouldSkipForRecursion(env)) return;
      const args = output?.args ?? input?.args ?? {};
      const payload = {
        plugin_source: "opencode",
        hook: "tool.execute.before",
        tool: input?.tool,
        sessionID: input?.sessionID,
        directory: ctx?.directory,
        worktree: ctx?.worktree,
        args,
      };
      for (const recipe of matchingRecipes("pre_shell", input?.tool)) {
        const result = spawnSecfooHook(recipe, payload, env, spawnFn);
        if (result?.decision === "deny") {
          throw new Error(result.reason || result.message || "Blocked by secfoo commit-guard.");
        }
      }
    },

    "tool.execute.after": async (
      input: { tool?: string; sessionID?: string; args?: Record<string, unknown> },
    ) => {
      if (shouldSkipForRecursion(env)) return;
      const payload = {
        plugin_source: "opencode",
        hook: "tool.execute.after",
        tool: input?.tool,
        sessionID: input?.sessionID,
        directory: ctx?.directory,
        worktree: ctx?.worktree,
        args: input?.args ?? {},
      };
      for (const recipe of matchingRecipes("post_edit", input?.tool)) {
        const result = await spawnSecfooHookAsync(recipe, payload, env, spawnAsyncFn);
        const msg = result?.additionalContext || result?.message;
        if (msg) {
          await emitSessionFeedback(ctx, input?.sessionID, msg, "synthetic");
        }
      }
    },

    event: async (input: { event?: { type?: string; properties?: Record<string, unknown> } }) => {
      const evType = input?.event?.type;
      const props = input?.event?.properties;
      if (evType === "session.created") {
        await onSessionCreated({ properties: props as { info?: { id?: string } } });
      } else if (evType === "session.idle") {
        await onSessionIdle({ properties: props as { sessionID?: string } });
      } else if (evType === "session.deleted") {
        await onSessionDeleted({ properties: props as { info?: { id?: string } } });
      }
    },

    "session.created": onSessionCreated,
    "session.idle": onSessionIdle,
    "session.deleted": onSessionDeleted,
  };
}

export const SecfooPlugin = async (ctx: OpenCodePluginContext) => createSecfooHooks(ctx);
export default SecfooPlugin;
