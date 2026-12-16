import { describe, expect, test } from "bun:test"

import { agentBody, TUNING, tuningPatch } from "./agent.ts"

// The live agent as ElevenLabs had it for the Azai calls (Dec 15): every sound cut it off.
const azai = {
  agent_id: "agent_x",
  conversation_config: {
    turn: {
      turn_timeout: 8,
      turn_eagerness: "patient",
      interruption_ignore_terms: [],
      interruption_ignore_term_languages: [],
      merge_with_default_ignore_terms: false,
    },
    vad: { background_voice_detection: false },
  },
}

describe("tuningPatch", () => {
  test("an agent that stops at every sound is patched to filter background speech and ride out openers", () => {
    const patch = tuningPatch(azai)
    expect(patch?.conversation_config.vad.background_voice_detection).toBe(true)
    expect(patch?.conversation_config.turn.interruption_ignore_terms).toContain("hello")
    expect(patch?.conversation_config.turn.merge_with_default_ignore_terms).toBe(true)
  })

  test("an agent already tuned isn't patched", () => {
    const tuned = {
      conversation_config: {
        ...azai.conversation_config,
        turn: { ...azai.conversation_config.turn, ...TUNING.turn },
        vad: { ...TUNING.vad },
      },
    }
    expect(tuningPatch(tuned)).toBeNull()
  })

  test("an answer without the settings at all is patched", () => {
    expect(tuningPatch({})).not.toBeNull()
    expect(tuningPatch(null)).not.toBeNull()
  })

  test("the agent as written here carries the tuning", () => {
    expect(tuningPatch(agentBody())).toBeNull()
  })

  test("ignored terms fit ElevenLabs' limits", () => {
    expect(TUNING.turn.interruption_ignore_terms.length).toBeLessThanOrEqual(300)
    for (const term of TUNING.turn.interruption_ignore_terms) {
      expect(term.length).toBeLessThanOrEqual(20)
    }
  })
})
