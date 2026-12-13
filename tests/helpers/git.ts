/** Tests that invoke Git are local only. CI=false and CI=0 explicitly select a local run. */
export const runGitTests = ![process.env.CI, process.env.GITHUB_ACTIONS].some(
  (value) => value && !/^(false|0)$/i.test(value),
);

/** Source initialization also commits in a staging repository outside the fixture's local Git config. */
export const fixtureGitIdentity = {
  GIT_AUTHOR_NAME: "Uttori ASM Fixture",
  GIT_AUTHOR_EMAIL: "fixture@uttori.invalid",
  GIT_COMMITTER_NAME: "Uttori ASM Fixture",
  GIT_COMMITTER_EMAIL: "fixture@uttori.invalid",
} as const;

/** AVA isolates each test file's environment. Child Git processes inherit this worker's identity. */
export function configureFixtureGitIdentity(): void {
  Object.assign(process.env, fixtureGitIdentity);
}
