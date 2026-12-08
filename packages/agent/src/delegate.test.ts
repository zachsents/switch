// Dec 8: task_status and task_steer answered "No task" to ids agents passed bare (`bbed2988c531`)
// or as a link. Every form an agent sees or guesses names the same task.
import { expect, test } from "bun:test"

import { taskIdOf } from "./delegate.ts"

test("a task's id in any form", () => {
  for (const raw of [
    "task-bbed2988c531",
    "bbed2988c531",
    " bbed2988c531 ",
    "switchboard://thread/task-bbed2988c531",
    "switch://task/bbed2988c531",
    "switchboard://thread/task-bbed2988c531?seq=4",
  ]) {
    expect(taskIdOf(raw)).toBe("task-bbed2988c531")
  }
})

test("other threads stay as they are", () => {
  expect(taskIdOf("space:home")).toBe("space:home")
  expect(taskIdOf("unknown")).toBe("unknown")
})
