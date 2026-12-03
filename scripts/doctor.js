const { runDoctor, formatDoctorReport } = require('../src/ops/Doctor');

const rootIdx = process.argv.indexOf('--root');
const rootDir = rootIdx !== -1 && process.argv[rootIdx + 1] ? process.argv[rootIdx + 1] : undefined;

(async () => {
  const result = await runDoctor({ rootDir });
  console.log(formatDoctorReport(result));
  process.exit(result.ok ? 0 : 1);
})();
