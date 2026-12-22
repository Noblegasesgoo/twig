// Always isolate tests from a developer's live server and external credentials.
// Database integration tests explicitly select disposable TWIG_TEST_* databases.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("TWIG_TEAM_")) delete process.env[key];
}
