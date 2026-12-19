// A made-up brain for drawing the web build without a core (?fixture): a sync socket's snapshot
// frame, the shape brain.rs's Snapshot::of reads.
if (new URLSearchParams(location.search).has("fixture")) {
  const now = Date.now()
  const min = 60_000
  const line = (seq, who, text, ago, space = "home") => ({
    seq,
    time: now - ago * min,
    who,
    text,
    home: space,
    revision: seq,
  })
  window.SWITCH_SNAPSHOT = JSON.stringify({
    seq: 40,
    state: {
      spaces: [
        { id: "garden", name: "Garden", parent: "home", made: 1, about: "Beds, seeds and watering" },
        { id: "trip", name: "Trip to Lisbon", parent: "home", made: 2, about: "Flights, stays, plans" },
        { id: "house", name: "House", parent: "home", made: 3, about: "Repairs and bills" },
        { id: "kitchen", name: "Kitchen", parent: "house", made: 4, about: "The remodel" },
      ],
      chats: [
        {
          space: "home",
          more: false,
          lines: [
            line(31, "user", "what's on for this weekend?", 42),
            line(
              32,
              "agent",
              "saturday: the farmers market opens at 8, and the tomato seedlings want potting up. sunday is clear.",
              41,
            ),
            line(33, "user", "remind me about the seedlings saturday morning", 40),
            line(34, "agent", "done, saturday 9am.", 40),
            line(35, "user", "and did the plumber confirm?", 12),
            line(
              36,
              "agent",
              "yes, **Tuesday between 10 and 12**. they'll text 30 minutes out. the quote is $240 for the kitchen tap.",
              11,
            ),
          ],
        },
      ],
      warm: [
        { space: "home", seq: 36 },
        { space: "trip", seq: 20 },
      ],
      reads: [{ space: "home", seq: 34 }],
      replies: [{ space: "home", seq: 36 }],
      prefs: {},
    },
  })
}
