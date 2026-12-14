# The candidate fix: .menuActionDismissBehavior(.enabled) on each palette Button (after its label
# block) and on the Emoji button, in TapbackMenu (Bubble.swift).
import sys
p = "apps/iphone/Switchboard/Views/Bubble.swift"
s = open(p).read()
old = """            Tapbacks.image(r, chosen: mine == r, ink: ink, scheme: scheme)
          }
        }
"""
new = """            Tapbacks.image(r, chosen: mine == r, ink: ink, scheme: scheme)
          }
        }
        .menuActionDismissBehavior(.enabled)
"""
emoji_old = 'if let onEmoji { Button("Emoji", systemImage: "face.smiling", action: onEmoji) }'
emoji_new = 'if let onEmoji { Button("Emoji", systemImage: "face.smiling", action: onEmoji).menuActionDismissBehavior(.enabled) }'
assert s.count(old) == 1 and s.count(emoji_old) == 1, "TapbackMenu changed"
open(p, "w").write(s.replace(old, new).replace(emoji_old, emoji_new))
print("patched")
