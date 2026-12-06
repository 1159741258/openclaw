import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { delegateCompactionToRuntime } from "../../context-engine/delegate.js";
import type { ContextEngine } from "../../context-engine/types.js";
import {
  type InternalHookEvent,
  registerInternalHook,
  unregisterInternalHook,
} from "../../hooks/internal-hooks.js";
import { compactEmbeddedAgentSessionOnDemand } from "./compact.runtime.js";
import * as compactionHooks from "./compaction-hooks.js";
import { withRecoveryFixture } from "./run.compaction-runtime.test-support.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";

// The queued host owns the hook pair; the delegated runtime must only add its
// internal events. Simulate the native runtime contract at the delegation seam:
// the real bridge, hooks, and refresh run, while only the model call is stubbed.
vi.mock("./compact.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compact.runtime.js")>();
  return { ...actual, compactEmbeddedAgentSessionOnDemand: vi.fn() };
});

describe("owning context engine delegation during recovery", () => {
  it("emits one plugin hook pair and keeps refresh plus internal events", async () => {
    const postEffects = vi.spyOn(compactionHooks, "runPostCompactionSideEffects");
    await withRecoveryFixture({}, async (fixture) => {
      const realCompact = expectDefined(
        fixture.compact.getMockImplementation(),
        "Fixture must provide the real append implementation",
      );
      let engineParams: Parameters<ContextEngine["compact"]>[0] | undefined;
      fixture.compact.mockImplementation((params) => {
        engineParams = params;
        return delegateCompactionToRuntime(params);
      });
      const observedHostOwnership: Array<boolean | undefined> = [];
      const internalActions: string[] = [];
      const internalHandler = (event: InternalHookEvent) => {
        internalActions.push(event.action);
      };
      registerInternalHook("session", internalHandler);
      vi.mocked(compactEmbeddedAgentSessionOnDemand).mockImplementation(async (params) => {
        const recorder = readCompactionAccountingRecorder(params.contextEngineRuntimeContext);
        observedHostOwnership.push(recorder?.hostOwnsCompactionLifecycle);
        // Native compaction consults this recorder before selecting the plugin
        // runner; internal events stay unconditional.
        const hookRunner = recorder?.hostOwnsCompactionLifecycle ? null : fixture.hookRunner;
        const sessionFile = fixture.getSessionFile();
        const hookContext = {
          hookRunner,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey ?? fixture.target.sessionKey,
          sessionAgentId: params.agentId,
          workspaceDir: params.workspaceDir,
          assertActive: fixture.assertActive,
        };
        await compactionHooks.runCompactionHooks({
          ...hookContext,
          phase: "before",
          metrics: {
            messageCountBefore: 12,
            tokenCountBefore: 4_097,
            messageCountOriginal: 12,
            tokenCountOriginal: 4_097,
          },
        });
        const result = await realCompact(
          expectDefined(engineParams, "Delegated compaction must receive engine params"),
        );
        if (!recorder?.hostOwnsCompactionLifecycle) {
          await compactionHooks.runPostCompactionSideEffects({
            config: params.config,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            agentId: params.agentId,
            sessionFile,
            assertActive: fixture.assertActive,
          });
        }
        await compactionHooks.runCompactionHooks({
          ...hookContext,
          phase: "after",
          messageCountAfter: 8,
          tokensAfter: 3_000,
          compactedCount: 4,
          sessionFile,
          tokensBefore: 4_097,
        });
        return result;
      });
      try {
        await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
      } finally {
        unregisterInternalHook("session", internalHandler);
      }
      expect(fixture.beforeHook).toHaveBeenCalledTimes(1);
      expect(fixture.afterHook).toHaveBeenCalledTimes(1);
      expect(observedHostOwnership).toEqual([true]);
      expect(postEffects).toHaveBeenCalledTimes(1);
      expect(internalActions).toEqual(["compact:before", "compact:after"]);
    });
  });
});
