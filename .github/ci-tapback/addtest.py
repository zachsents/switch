# Adds the WalkUITests target and a Walk scheme to project.yml (CI only).
p = "apps/iphone/project.yml"
s = open(p).read()
target = """targets:
  WalkUITests:
    type: bundle.ui-testing
    platform: iOS
    sources:
      - path: ../../.github/ci-tapback/WalkUITests
    dependencies:
      - target: Switchboard
    settings:
      base:
        GENERATE_INFOPLIST_FILE: YES
        PRODUCT_BUNDLE_IDENTIFIER: dev.local.interaction38.walk
        TEST_TARGET_NAME: Switchboard
        SWIFT_VERSION: "5.0"
        SWIFT_DEFAULT_ACTOR_ISOLATION: nonisolated
        SWIFT_STRICT_CONCURRENCY: minimal
        SWIFT_APPROACHABLE_CONCURRENCY: NO
"""
assert s.count("\ntargets:\n") == 1
s = s.replace("\ntargets:\n", "\n" + target, 1)
s += """
schemes:
  Walk:
    build:
      targets:
        Switchboard: all
        WalkUITests: [test]
    test:
      targets:
        - WalkUITests
"""
open(p, "w").write(s)
print("added")
