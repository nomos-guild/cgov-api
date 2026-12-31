import { startAllJobs } from "../src/jobs";
import { startIngestionCronJob } from "../src/jobs/runIngestionCronJob";

jest.mock("../src/jobs/runIngestionCronJob", () => ({
  startIngestionCronJob: jest.fn(),
}));

const register = jest.mocked(startIngestionCronJob);
const previous = process.env.DISABLE_GITHUB_CRON;

afterEach(() => {
  register.mockClear();
  if (previous === undefined) delete process.env.DISABLE_GITHUB_CRON;
  else process.env.DISABLE_GITHUB_CRON = previous;
});

it("pauses only GitHub jobs without needing to remove the token", () => {
  process.env.DISABLE_GITHUB_CRON = "false";
  startAllJobs();
  const enabled = register.mock.calls.map(([job]) => job.scheduleEnvKey);
  const governance = enabled.filter(key => !key.startsWith("GITHUB_"));
  expect(enabled.length - governance.length).toBe(5);
  expect(governance).toContain("PROPOSAL_SYNC_SCHEDULE");
  register.mockClear();
  process.env.DISABLE_GITHUB_CRON = "true";
  startAllJobs();
  expect(register.mock.calls.map(([job]) => job.scheduleEnvKey)).toEqual(governance);
});
