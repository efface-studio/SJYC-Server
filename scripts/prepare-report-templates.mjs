// 센터가 제공한 두 고정 양식에서 출력에 필요한 서식만 추출한다.
// 개발 시 한 번 사용한다. 운영 API는 사용자 파일이나 외부 경로를 받지 않는다.
// node scripts/prepare-report-templates.mjs <월별 전체실적> <통합실적관리>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const output = (process.env.SJYC_REPORT_DIR || 'assets/report-templates') + '/';
mkdirSync(output, { recursive: true });
const cells = /<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
const stripType = (attrs) => attrs.replace(/ t="[^"]*"/g, '');
const load = (path) =>
  Object.fromEntries(
    Object.entries(unzipSync(readFileSync(path)))
      .filter(([name]) => name.endsWith('.xml') || name.endsWith('.rels'))
      .filter(([name]) => !name.startsWith('docProps/') && name !== 'xl/calcChain.xml')
      .map(([name, bytes]) => [
        name,
        strFromU8(bytes)
          .replace(/<mc:AlternateContent>[\s\S]*?<\/mc:AlternateContent>/g, '')
          .replace(/<xr:revisionPtr\b[^>]*\/>/g, '')
          .replace(/<Relationship [^>]*(?:printerSettings|docProps|calcChain)[^>]*\/>/g, '')
          .replace(/<Override [^>]*(?:docProps|calcChain)[^>]*\/>/g, '')
          .replace(/<Default Extension="bin"[^>]*\/>/g, '')
          .replace(/(<pageSetup [^>]*?) r:id="[^"]*"/g, '$1')
          .replace(/<c:numCache>[\s\S]*?<\/c:numCache>/g, '')
          .replace(
            /<calcPr [^>]*\/>/g,
            '<calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/>',
          ),
      ]),
  );
const sheet = (n) => 'xl/worksheets/sheet' + n + '.xml';
const monthly = load(process.argv[2]);
const combined = load(process.argv[3]);
if (
  !monthly[sheet(30)] ||
  monthly[sheet(31)] ||
  !combined[sheet(15)] ||
  !combined['xl/workbook.xml'].includes('name="전체실적"')
)
  throw new Error('센터 양식의 시트 구성이 다릅니다.');

const strings = (data) =>
  [...data['xl/sharedStrings.xml'].matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    m[1].replace(/<[^>]*>/g, '').replaceAll('&amp;', '&'),
  );
const table = (book, n) => {
  const sst = strings(book),
    rows = {};
  for (const [, col, num, attrs, body] of book[sheet(n)].matchAll(cells)) {
    const value = body?.match(/<v>([\s\S]+?)<\/v>/)?.[1];
    if (value) (rows[num] ??= {})[col] = attrs.includes('t="s"') ? sst[Number(value)] : value;
  }
  return rows;
};
const teams = [];
const total = table(combined, 3);
for (let i = 10; i <= 14; i++) teams.push(total[i].C);
const source = Object.values(table(combined, 14)).filter((row) => row.G === 'Y' && row.D);
const detail = teams.map((_, i) => table(combined, 9 + i));
const daily = table(monthly, 1);
const catalog = source.map(({ A: team, D: name, E: goal, F: enabled }) => {
  const index = teams.indexOf(team);
  // 팀과 사업 이름이 같아도 상단 집계 행과 구분한다.
  const rowIn = (rows, start) =>
    Number(Object.keys(rows).find((n) => Number(n) >= start && rows[n].C === name));
  const row = rowIn(total, 16),
    teamRow = rowIn(detail[index], 12);
  if (!row || !teamRow || daily[row]?.C !== name) throw new Error('실적표 매핑 확인 필요 ' + name);
  return { name, team: index, goal: Number(goal || 0), row, teamRow, enabled: enabled === 'Y' };
});
if (
  catalog.length !== 79 ||
  new Set(catalog.map((c) => c.row)).size !== catalog.length ||
  new Set(catalog.map((c) => c.team + '/' + c.teamRow)).size !== catalog.length
)
  throw new Error('프로그램 기준정보 불일치');
writeFileSync(output + 'catalog.json', JSON.stringify({ teams, catalog }, null, 2) + '\n');

function save(book, file) {
  const used = new Set();
  let count = 0;
  for (const [name, xml] of Object.entries(book)) {
    if (name.endsWith('.rels') && !xml.includes('<Relationship ')) delete book[name];
    if (!name.startsWith('xl/worksheets/sheet')) continue;
    for (const match of xml.matchAll(/<c r="[^"]+"[^>]* t="s"[^>]*><v>(\d+)<\/v>/g)) {
      used.add(Number(match[1]));
      count++;
    }
  }
  let i = 0;
  book['xl/sharedStrings.xml'] = book['xl/sharedStrings.xml']
    .replace(/<si>[\s\S]*?<\/si>/g, (v) => (used.has(i++) ? v : '<si><t></t></si>'))
    .replace(/ count="\d+"/, ' count="' + count + '"');
  const parts = Object.fromEntries(Object.entries(book).map(([k, v]) => [k, strToU8(v)]));
  writeFileSync(output + file + '.zip', zipSync(parts, { level: 6, mtime: new Date(2026, 0, 1) }));
}

// 날짜별로 열 너비, 행 높이 및 조건부 서식이 다르므로 30장 모두 정리한다.
for (let i = 1; i <= 30; i++) {
  monthly[sheet(i)] = monthly[sheet(i)].replace(cells, (raw, c, r, attrs) => {
    if ((c === 'B' && r === '3') || (+r >= 9 && +r <= 94 && !['A', 'B', 'C'].includes(c)))
      return '<c r="' + c + r + '"' + stripType(attrs) + '/>';
    return raw;
  });
}
monthly['xl/workbook.xml'] = monthly['xl/workbook.xml']
  .replace(/<sheets>[\s\S]*?<\/sheets>/, '<sheets/>')
  .replace(/<definedNames>[\s\S]*?<\/definedNames>/, '<definedNames/>')
  .replace(/(activeTab|firstSheet)="\d+"/g, '$1="0"');
monthly['xl/_rels/workbook.xml.rels'] = monthly['xl/_rels/workbook.xml.rels'].replace(
  /<Relationship [^>]*Target="worksheets\/sheet\d+\.xml"[^>]*\/>/g,
  '',
);
monthly['[Content_Types].xml'] = monthly['[Content_Types].xml'].replace(
  /<Override PartName="\/xl\/worksheets\/sheet\d+\.xml"[^>]*\/>/g,
  '',
);
save(monthly, 'daily');

for (let i = 2; i <= 15; i++) {
  const isInput = i >= 4 && i <= 8;
  combined[sheet(i)] = combined[sheet(i)].replace(cells, (raw, c, r, attrs, body = '') => {
    const blank = '<c r="' + c + r + '"' + stripType(attrs) + '/>';
    if (isInput && ((+r >= 3 && /^[A-Q]$/.test(c)) || (c === 'Y' && r === '2'))) return blank;
    if (i === 15 && +r >= 4 && /^[C-I]$/.test(c)) return blank;
    if (i !== 14 && c === 'B' && r === '3') return blank;
    // 고정 기준정보 및 보고서 항목명 이외의 과거 실적 캐시를 보관하지 않는다.
    if (i === 14 || ((i === 3 || i >= 9) && /^[ABC]$/.test(c))) return raw;
    if (body.includes('<f')) {
      const formula = body.replace(/<v(?:\/>|>[\s\S]*?<\/v>)/g, '');
      return '<c r="' + c + r + '"' + stripType(attrs) + '>' + formula + '</c>';
    }
    return raw;
  });
}
save(combined, 'integrated');
