import { strFromU8, strToU8 } from 'fflate';
import { AppException } from '../common/app-exception';
import { catalog, teams, type Entry } from './performance';
import { Fill, pack, serial, updatePart, worksheet } from './worksheet';
import { readTemplate } from './templates';

const sum = (v: number[]) => v.reduce((acc, n) => acc + n, 0);
const ratio = (n: number, d: number) => (d ? n / d : 0);
const triplet = (m: number, f: number) => [m, f, m + f];
const two = (n: number) => String(n).padStart(2, '0');
function totals(rows: Entry[]) {
  const counts = Array<number>(14).fill(0);
  for (const row of rows)
    row.values.forEach((n, i) => {
      counts[i] = counts[i]! + n;
    });
  const [babyM, babyF] = counts,
    teens = counts.slice(2, 12);
  const child = triplet(babyM!, babyF!),
    adult = triplet(counts[12]!, counts[13]!);
  const youth = triplet(sum(teens.filter((_, i) => i % 2 === 0)), sum(teens.filter((_, i) => i % 2 === 1)));
  const total = triplet(sum(counts.filter((_, i) => i % 2 === 0)), sum(counts.filter((_, i) => i % 2 === 1)));
  const compact = [child[2]!, youth[2]!, adult[2]!, total[2]!];
  return {
    basic: [...child, ...youth, ...adult, ...total],
    detail: [...child, ...teens, youth[2]!, ...adult, total[2]!],
    compact,
    count: total[2]!,
    youth: youth[2]!,
  };
}
type CatalogEntry = (typeof catalog)[number];
function periods(rows: Entry[], date: string) {
  const year = rows.filter((r) => r.day <= date && r.day.slice(0, 4) === date.slice(0, 4));
  const month = year.filter((r) => r.day.slice(0, 7) === date.slice(0, 7));
  return [totals(month.filter((r) => r.day === date)), totals(month), totals(year)] as const;
}
// 제공받은 수치 목표는 2026년 기준이다. 다른 연도에 자동으로 이월하지 않는다.
const target = (programs: CatalogEntry[], date: string) =>
  date.startsWith('2026-') ? sum(programs.map((p) => p.goal)) : 0;
function output(date: string, rows: Entry[], team?: number) {
  const fill = new Fill();
  fill.set('B3', serial(date));
  function line(index: number, data: Entry[], programs: CatalogEntry[]) {
    const ranges = periods(data, date);
    fill.row(index, 4, [
      ...ranges.flatMap((t) => (team === undefined ? t.basic : t.detail)),
      ratio(ranges[2].count, target(programs, date)),
    ]);
  }
  const programs = catalog.filter((p) => team === undefined || p.team === team);
  line(9, rows, programs);
  if (team === undefined)
    teams.forEach((_, i) =>
      line(
        10 + i,
        rows.filter((r) => r.team === i),
        programs.filter((p) => p.team === i),
      ),
    );
  line(team === undefined ? 15 : 10, [], []);
  for (const p of programs)
    line(
      team === undefined ? p.row : p.teamRow,
      rows.filter((r) => r.program === p.name),
      [p],
    );
  return fill;
}
export function dailyWorkbook(month: string, rows: Entry[]) {
  const book = readTemplate('daily');
  const base = strFromU8(book[worksheet(1)]!);
  const [year, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(year!, m!, 0)).getUTCDate();
  const sheets: string[] = [],
    relations: string[] = [],
    types: string[] = [],
    areas: string[] = [];
  for (let day = 1; day <= days; day++) {
    const name = m + '.' + day,
      rel = 'rIdDaily' + day;
    const fill = output(month + '-' + two(day), rows);
    const template = book[worksheet(day)] ? strFromU8(book[worksheet(day)]!) : base;
    // 31일은 기본 일자 서식을 사용하고 중복된 원본 시트 식별자를 남기지 않는다.
    const xml = template
      .replace(/ xr:uid="[^"]*"/, '')
      .replace(/ tabSelected="1"/g, '')
      .replace('<sheetView ', day === days ? '<sheetView tabSelected="1" ' : '<sheetView ');
    book[worksheet(day)] = strToU8(fill.render(xml));
    sheets.push('<sheet name="' + name + '" sheetId="' + day + '" r:id="' + rel + '"/>');
    relations.push(
      '<Relationship Id="' +
        rel +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' +
        day +
        '.xml"/>',
    );
    types.push(
      '<Override PartName="/xl/worksheets/sheet' +
        day +
        '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    );
    areas.push(
      '<definedName name="_xlnm.Print_Area" localSheetId="' +
        (day - 1) +
        '">&apos;' +
        name +
        '&apos;!$A$1:$AN$94</definedName>',
    );
  }
  for (let day = days + 1; day <= 30; day++) delete book[worksheet(day)];
  updatePart(book, 'xl/workbook.xml', (xml) =>
    xml
      .replace(/activeTab="\d+"/, 'activeTab="' + (days - 1) + '"')
      .replace('<sheets/>', '<sheets>' + sheets.join('') + '</sheets>')
      .replace('<definedNames/>', '<definedNames>' + areas.join('') + '</definedNames>'),
  );
  updatePart(book, 'xl/_rels/workbook.xml.rels', (xml) =>
    xml.replace('</Relationships>', relations.join('') + '</Relationships>'),
  );
  updatePart(book, '[Content_Types].xml', (xml) => xml.replace('</Types>', types.join('') + '</Types>'));
  updatePart(book, 'xl/sharedStrings.xml', (xml) =>
    xml.replace(/ count="(\d+)"/, (_, count) => ' count="' + Math.round((Number(count) * days) / 30) + '"'),
  );
  return pack(book);
}
const maxInputRows = 2999;
const maxTextLength = 32767;
// 원본 수식 범위를 유지한다. 공간별 행을 모두 쓰기 어려울 때만 같은 날 같은 사업을
// 한 줄로 합치고, 비고에 지점·공간별 인원을 병기한다. 원본 방문 데이터는 변경하지 않는다.
function fitInputRows(source: Entry[]) {
  if (source.length <= maxInputRows) return source;
  const grouped = new Map<string, Entry>();
  for (const row of source) {
    const key = JSON.stringify([row.day, row.program]);
    const note = row.note + ' (' + sum(row.values) + '명)';
    const group = grouped.get(key);
    if (group && group.note.length + note.length + 2 <= maxTextLength) {
      group.note += ', ' + note;
      row.values.forEach((v, i) => {
        group.values[i] = group.values[i]! + v;
      });
    } else {
      if (group) grouped.set(key + '#' + grouped.size, group);
      grouped.set(key, { ...row, note, values: [...row.values] });
    }
  }
  return [...grouped.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function inputSheet(date: string, source: Entry[]) {
  const rows = fitInputRows(source);
  const fill = new Fill();
  if (rows.length > maxInputRows)
    throw new AppException(
      'VALIDATION',
      '팀 입력 시트의 집계 범위(2,999행)를 초과했습니다. 지점을 선택해 주세요.',
    );
  fill.set('Y2', serial(date));
  fill.row(4, 24, totals(rows.filter((r) => r.day === date)).compact);
  rows.forEach((row, i) => {
    fill.row(i + 3, 1, [
      serial(row.day),
      row.program,
      row.note,
      ...row.values,
      ...totals([row]).compact,
      '정상',
    ]);
  });
  return fill;
}
function dashboard(date: string, rows: Entry[]) {
  const fill = new Fill(),
    [year, month, day] = date.split('-').map(Number);
  const [d, m, y] = periods(rows, date),
    goal = target(catalog, date);
  fill.set('A1', year + '년 ' + month + '월 ' + day + '일 기준 중구청소년센터 실적 대시보드');
  fill.set('B3', serial(date));
  [d.count, m.count, y.count, goal, ratio(y.count, goal), ratio(y.youth, y.count)].forEach((v, i) =>
    fill.row(6, 1 + i * 3, [v]),
  );
  teams.forEach((_, i) => {
    const [daily, monthly, annual] = periods(
      rows.filter((r) => r.team === i),
      date,
    );
    const base = target(
      catalog.filter((p) => p.team === i),
      date,
    );
    fill.row(12 + i, 2, [
      base,
      annual.count,
      ratio(annual.count, base),
      monthly.count,
      daily.count,
      ratio(annual.youth, annual.count),
      !base ? '목표 미입력' : annual.count >= base ? '달성' : '진행중',
    ]);
  });
  let cumulative = 0;
  for (let i = 1; i <= 12; i++) {
    const ym = year + '-' + two(i);
    const first = serial(ym + '-01');
    const within = i <= month!;
    const part = totals(rows.filter((r) => r.day.startsWith(ym) && r.day <= date));
    cumulative += part.count;
    fill.row(
      19 + i,
      1,
      within
        ? [first, ...part.compact, cumulative, ratio(part.youth, part.count), month === i ? '기준월' : '']
        : [first, '', '', '', '', '', '', '기준일 이후'],
    );
    fill.row(75 + i, 1, within ? [first, ...part.compact] : [first]);
  }
  y.compact.slice(0, 3).forEach((v, i) => fill.row(20 + i, 11, [v, ratio(v, y.count)]));
  return fill;
}
export function integratedWorkbook(date: string, source: Entry[]) {
  const book = readTemplate('integrated');
  const rows = source.filter((row) => row.day.slice(0, 4) === date.slice(0, 4) && row.day <= date);
  const apply = (n: number, fill: Fill) => updatePart(book, worksheet(n), (xml) => fill.render(xml));
  const board = dashboard(date, rows);
  // 미리보기에서도 월별 추이와 팀별 목표 대비 실적이 보이도록 원본 차트 범위에 값을 연결한다.
  for (const chart of ['xl/charts/chart1.xml', 'xl/charts/chart2.xml']) {
    updatePart(book, chart, (xml) =>
      xml.replace(
        /<c:numRef><c:f>대시보드!\$([A-E])\$(\d+):\$\1\$(\d+)<\/c:f>/g,
        (reference, col: string, start: string, end: string) => {
          const size = Number(end) - Number(start) + 1;
          const format = col === 'A' ? 'm"월"' : '#,##0';
          const points = Array.from({ length: size }, (_, i) => {
            const value = board.cells.get(col + (Number(start) + i));
            return '<c:pt idx="' + i + '"><c:v>' + (value ?? '#N/A') + '</c:v></c:pt>';
          });
          return (
            reference +
            '<c:numCache><c:formatCode>' +
            format +
            '</c:formatCode><c:ptCount val="' +
            size +
            '"/>' +
            points.join('') +
            '</c:numCache>'
          );
        },
      ),
    );
  }
  apply(2, board);
  apply(3, output(date, rows));
  teams.forEach((_, i) => {
    const teamRows = rows.filter((r) => r.team === i);
    apply(4 + i, inputSheet(date, teamRows));
    if (!date.startsWith('2026-'))
      updatePart(book, worksheet(4 + i), (xml) =>
        xml
          .replaceAll('DATE(2026,', 'DATE(' + date.slice(0, 4) + ',')
          .replaceAll('2026년 날짜만 입력하세요.', date.slice(0, 4) + '년 날짜만 입력하세요.'),
      );
    apply(9 + i, output(date, teamRows, i));
  });
  if (!date.startsWith('2026-'))
    updatePart(book, worksheet(14), (xml) =>
      xml.replace(/<c r="E(\d+)"([^>]*)><v>[^<]*<\/v><\/c>/g, (cell, n, attrs) =>
        n === '1' ? cell : '<c r="E' + n + '"' + attrs + '/>',
      ),
    );
  return pack(book);
}
