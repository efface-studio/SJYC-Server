import { vi } from 'vitest';
import { strFromU8, unzipSync, type Unzipped } from 'fflate';
import {
  catalog,
  csv,
  entries,
  reportProgram,
  summarize,
  type Entry,
  type Visit,
} from '../src/reports/performance';
import { dailyWorkbook, integratedWorkbook } from '../src/reports/xlsx';
import { readTemplate, teams } from '../src/reports/templates';
import { serial, worksheet } from '../src/reports/worksheet';

vi.mock('../src/reports/templates', async (loadOriginal) => {
  const real = await loadOriginal<typeof import('../src/reports/templates')>();
  return real.configured ? real : { ...real, ...(await import('./report-fixture')) };
});

const base = catalog.find((p) => p.row === 85)!.name;
const career = catalog.find((p) => p.row === 89)!.name;
function entry(day: string, index: number, count: number, program = base): Entry {
  const values = Array<number>(14).fill(0);
  values[index] = count;
  return { day, program, team: reportProgram(program).team, note: '=계산 <놀이> & 음악실', values };
}
const rows = [
  entry('2025-12-31', 2, 40),
  entry('2026-10-31', 0, 3),
  entry('2026-11-01', 13, 4),
  entry('2026-11-19', 7, 5),
  entry('2026-11-19', 10, 2, career),
  entry('2026-11-30', 11, 6),
  entry('2026-12-01', 3, 20),
];
const part = (book: Unzipped, n: number) => strFromU8(book[worksheet(n)]!);
const value = (xml: string, addr: string) => {
  const tag = xml.match(new RegExp('<c r="' + addr + '"[^>]*?(?:/>|>([\\s\\S]*?)</c>)'))?.[1] ?? '';
  return tag.match(/<v>(.*?)<\/v>/)?.[1] ?? tag.match(/<t>(.*?)<\/t>/)?.[1];
};
const layout = (xml: string) =>
  xml.match(
    /<(?:dimension|col|row|mergeCell|pageMargins|pageSetup|printOptions|sheetProtection|dataValidation)\b[^>]*>/g,
  );
const formulaCount = (xml: string) => (xml.match(/<f\b/g) ?? []).length;

it('보고용 사업 79개를 팀 합계가 아닌 실제 프로그램 행에 각각 연결한다', () => {
  expect(catalog).toHaveLength(79);
  expect(new Set(catalog.map((p) => p.row)).size).toBe(79);
  expect(new Set(catalog.map((p) => p.team + ':' + p.teamRow)).size).toBe(79);
  expect(catalog.every((p) => p.row >= 16 && p.row <= 94 && p.teamRow >= 12 && p.teamRow <= 91)).toBe(true);
  expect(reportProgram(career)).toMatchObject({ team: 4, row: 89, teamRow: 12 });
  expect(reportProgram(base)).toMatchObject({ team: 2, row: 85, teamRow: 30 });
});

it('월별 전체실적 30개 시트의 일별 서식, 인쇄 범위와 일·월·연 누계를 유지한다', async () => {
  const book = unzipSync(await dailyWorkbook('2026-11', rows));
  const template = readTemplate('daily');
  const wb = strFromU8(book['xl/workbook.xml']!);
  expect(wb.match(/<sheet /g)).toHaveLength(30);
  expect(wb.match(/\$A\$1:\$AN\$94/g)).toHaveLength(30);
  expect(book['xl/styles.xml']).toEqual(template['xl/styles.xml']);
  for (let n = 1; n <= 30; n++) {
    expect(wb).toContain('name="11.' + n + '"');
    const sheet = part(book, n);
    expect(layout(sheet)).toEqual(layout(part(template, n)));
    expect(value(sheet, 'B3')).toBe(String(serial('2026-11-' + String(n).padStart(2, '0'))));
  }
  const sheet = part(book, 19);
  expect(['G9', 'H9', 'I9', 'O9', 'AA9', 'AM9'].map((a) => value(sheet, a))).toEqual([
    '2',
    '5',
    '7',
    '7',
    '11',
    '14',
  ]);
  expect(value(sheet, 'O85')).toBe('5');
  expect(value(sheet, 'O89')).toBe('2');
  expect(value(part(book, 30), 'AM9')).toBe('20');
});
it.each([
  ['2027-02', 28],
  ['2028-02', 29],
  ['2026-12', 31],
] as const)('월별 양식은 %s의 말일까지 만들고 사용하지 않는 시트를 남기지 않는다', async (month, days) => {
  const book = unzipSync(await dailyWorkbook(month, []));
  const wb = strFromU8(book['xl/workbook.xml']!);
  expect(wb.match(/<sheet /g)).toHaveLength(days);
  expect(Object.keys(book).filter((k) => k.startsWith('xl/worksheets/sheet'))).toHaveLength(days);
  expect(value(part(book, days), 'B3')).toBe(String(serial(month + '-' + days)));
  expect(value(part(book, days), 'AM9')).toBe('0');
  expect(value(part(book, days), 'AN9')).toBe('0');
});

it('통합 관리 15개 시트의 수식, 차트, 숨김, 비고 C열과 대시보드 수치를 보존한다', async () => {
  const book = unzipSync(await integratedWorkbook('2026-11-19', rows));
  const source = readTemplate('integrated');
  const workbook = strFromU8(book['xl/workbook.xml']!);
  expect(workbook).toBe(strFromU8(source['xl/workbook.xml']!));
  expect(workbook.match(/<sheet /g)).toHaveLength(15);
  expect(workbook.match(/state="hidden"/g)).toHaveLength(12);
  expect(Object.keys(book).filter((k) => k.startsWith('xl/charts/'))).toHaveLength(2);
  const trend = strFromU8(book['xl/charts/chart1.xml']!);
  expect(trend.match(/<c:numCache>/g)).toHaveLength(8);
  expect(trend).toContain('<c:pt idx="10"><c:v>11</c:v></c:pt>');
  expect(trend).toContain('<c:pt idx="11"><c:v>#N/A</c:v></c:pt>');
  const teamChart = strFromU8(book['xl/charts/chart2.xml']!);
  expect(teamChart).toContain('<c:pt idx="2"><c:v>12</c:v></c:pt>');
  expect(teamChart).toContain(teams[2]);
  for (let n = 1; n <= 15; n++) {
    const sheet = part(book, n),
      template = part(source, n);
    expect(formulaCount(sheet)).toBe(formulaCount(template));
    expect(layout(sheet)).toEqual(layout(template));
  }
  const all = part(book, 3);
  expect(['O9', 'AA9', 'AM9', 'AM85', 'AM89'].map((a) => value(all, a))).toEqual([
    '7',
    '11',
    '14',
    '12',
    '2',
  ]);
  expect(['A6', 'D6', 'G6'].map((a) => value(part(book, 2), a))).toEqual(['7', '11', '14']);
  const input = part(book, 6);
  expect(value(input, 'A3')).toBe(String(serial('2026-10-31')));
  expect(value(input, 'B3')).toBe(base);
  expect(value(input, 'C3')).toBe('=계산 &lt;놀이&gt; &amp; 음악실');
  expect(input).toMatch(/<c r="C3" [^>]*t="inlineStr">/);
  expect(value(input, 'K5')).toBe('5');
  expect(value(input, 'U5')).toBe('5');
  expect(value(input, 'A6')).toBeUndefined();
  expect(value(input, 'AA4')).toBe('5');
  const team = part(book, 11);
  expect(['L30', 'Q30', 'U30', 'AM30', 'BE30'].map((a) => value(team, a))).toEqual([
    '5',
    '5',
    '5',
    '9',
    '12',
  ]);
  expect(value(part(book, 13), 'U12')).toBe('2');
  expect(value(part(book, 15), 'I4')).toBeUndefined();
});
it('다음 해 출력에서 2026년 목표를 비우며 연도 유효성 검사와 시트 행 번호를 구별한다', async () => {
  const book = unzipSync(await integratedWorkbook('2027-01-10', [...rows, entry('2027-01-10', 0, 1)]));
  expect(value(part(book, 14), 'E2')).toBeUndefined();
  expect(value(part(book, 2), 'J6')).toBe('0');
  expect(part(book, 6)).toContain('DATE(2027,1,1)');
  expect(part(book, 6)).toContain('DATE(2027,12,31)');
  expect(part(book, 6)).toContain('<c r="A2026"');
  expect(value(part(book, 3), 'AM9')).toBe('1');
});

it('팀 입력 범위가 넘을 때만 일자와 사업별로 모으고 공간별 비고와 연인원을 보존한다', async () => {
  const many = Array.from({ length: 3000 }, (_, i) => ({
    ...entry('2026-01-' + String(1 + Math.floor(i / 100)).padStart(2, '0'), i % 2, 1),
    note: '분관 · 공간' + ((i % 100) + 1),
  }));
  const book = unzipSync(await integratedWorkbook('2026-11-19', many));
  const input = part(book, 6);
  expect(value(input, 'C3')).toContain('분관 · 공간1 (1명), 분관 · 공간2 (1명)');
  expect(value(input, 'C3')).toContain('분관 · 공간100 (1명)');
  expect([value(input, 'D3'), value(input, 'E3'), value(input, 'U3')]).toEqual(['50', '50', '100']);
  expect(value(part(book, 3), 'AM9')).toBe('3000');
  expect(many[0]?.values[0]).toBe(1);
});

it('일자·사업별로 모은 뒤에도 원본 입력 범위를 벗어나면 누락 없이 오류로 알린다', () => {
  const byTeam = teams.map((_, i) => catalog.filter((p) => p.team === i));
  const programs = byTeam.sort((a, b) => b.length - a.length)[0]!;
  const many = Array.from({ length: 3000 }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / programs.length))).toISOString().slice(0, 10);
    return entry(day, 4, 1, programs[i % programs.length]!.name);
  });
  expect(() => integratedWorkbook('2026-12-31', many)).toThrow(/2,999/);
});

it('같은 회원의 여러 방문은 실인원과 연인원을 구분하며 CSV 수식과 회원 식별자는 제외한다', () => {
  const visit: Visit = {
    id: 'r',
    date: '2026-11-19',
    checkedInAt: new Date(),
    checkedOutAt: null,
    usedSpaceName: '=A2',
    usedBranch: '@A1',
    usedCategory: '카페',
    usedReportProgram: base,
    spaceId: 's',
    attendees: [{ userId: 'hidden-visitor-id', ageGroup: '고등', sex: '여', residence: '타지역' }],
  };
  const list = [visit, { ...visit, id: 'r2' }];
  expect(summarize(list)[0]).toMatchObject({ unique: 1, visits: 2, local: 0, other: 2, total: 2 });
  expect(entries(list)).toHaveLength(1);
  expect(entries(list)[0]?.values[7]).toBe(2);
  const text = csv(list).toString('utf8');
  expect(text).toContain('"\'=A2"');
  expect(text).toContain('"\'@A1"');
  expect(text).not.toContain('hidden-visitor-id');
});
