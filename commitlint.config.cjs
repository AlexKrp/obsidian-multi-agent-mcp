module.exports = {
  // One squash merge went to main without a scope, and history is not rewritten. A release checks all of it.
  ignores: [(message) => message.split("\n")[0] === "feat: fixes from the first pilot, for 0.2.0 (#13)"],
  extends: ["@commitlint/config-conventional"],
  rules: {
    "scope-empty": [2, "never"],
    "scope-case": [2, "always", "kebab-case"],
    "header-max-length": [2, "always", 100],
    "body-max-line-length": [2, "always", 120]
  }
};
