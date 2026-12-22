import { AppException } from '../common/app-exception';
import { catalog, fallbackProgram, teams } from './templates';

export const bands = ['유아', '초등', '중등', '고등', '후기', '미확인', '성인'] as const;
const primary = catalog.find((p) => p.row === 85 && p.enabled);
export const programs = catalog
  .filter((p) => p.enabled)
  .sort((a, b) => Number(b === primary) - Number(a === primary));
export const programLabel = (name: string) => (name === fallbackProgram && primary ? primary.name : name);
export function reportProgram(name: string) {
  const record = catalog.find((p) => p.name === programLabel(name));
  if (!record) throw new AppException('VALIDATION', '센터 기준정보에 등록된 보고 프로그램을 선택해 주세요.');
  return record;
}
export interface Visit {
  id: string;
  date: string;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  usedSpaceName: string | null;
  usedBranch: string | null;
  usedCategory: string | null;
  usedReportProgram: string | null;
  spaceId: string;
  attendees: { userId: string; ageGroup: string; sex: string; residence: string }[];
}
export function summarize(visits: Visit[]) {
  const groups = new Map<
    string,
    {
      level: string;
      branch: string;
      category: string;
      space: string;
      spaceId: string;
      visits: number;
      unique: Set<string>;
      counts: number[];
      local: number;
      other: number;
    }
  >();
  for (const visit of visits) {
    const branch = visit.usedBranch ?? '',
      category = visit.usedCategory ?? '',
      space = visit.usedSpaceName ?? '';
    for (const [level, ...path] of [
      ['전체'],
      ['지점', branch],
      ['카테고리', branch, category],
      ['공간', branch, category, visit.spaceId],
    ] as const) {
      const key = JSON.stringify([level, ...path]);
      const group = groups.get(key) ?? {
        level,
        branch: path[0] ?? '',
        category: path[1] ?? '',
        space: path[2] ? space : '',
        spaceId: path[2] ?? '',
        visits: 0,
        unique: new Set<string>(),
        counts: Array<number>(14).fill(0),
        local: 0,
        other: 0,
      };
      group.visits++;
      for (const p of visit.attendees) {
        group.unique.add(p.userId);
        if (p.residence === '중구') group.local++;
        else group.other++;
        const index = bucket(p);
        group.counts[index] = (group.counts[index] ?? 0) + 1;
      }
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(({ unique, ...g }) => ({
    ...g,
    total: g.local + g.other,
    unique: unique.size,
  }));
}
export function bucket(person: { ageGroup: string; sex: string }) {
  const band = bands.findIndex((b) => b === person.ageGroup);
  if (band < 0 || !['남', '여'].includes(person.sex))
    throw new AppException('VALIDATION', '실적의 연령대와 성별을 확인해 주세요.');
  return band * 2 + Number(person.sex === '여');
}
export function csv(visits: Visit[]) {
  const rows = [
    [
      '집계 단위',
      '지점',
      '공간 카테고리',
      '공간',
      '이용 건수',
      '실인원',
      '연인원',
      ...bands.flatMap((b) => [b + ' 남', b + ' 여']),
      '중구',
      '타지역',
    ],
    ...summarize(visits).map((g) => [
      g.level,
      g.branch,
      g.category,
      g.space,
      g.visits,
      g.unique,
      g.total,
      ...g.counts,
      g.local,
      g.other,
    ]),
  ];
  const escape = (v: string | number) =>
    '"' +
    String(v)
      .replace(/^(?=\s*[=+@-]|[\r\n\t])/, "'")
      .replaceAll('"', '""') +
    '"';
  return Buffer.from('\uFEFF' + rows.map((row) => row.map(escape).join(',')).join('\r\n') + '\r\n');
}
export type Entry = { day: string; team: number; program: string; note: string; values: number[] };
export function entries(visits: Visit[]) {
  const rows = new Map<string, Entry>();
  for (const v of visits) {
    const label = reportProgram(v.usedReportProgram ?? '');
    const key = JSON.stringify([v.date, label.name, v.usedBranch, v.spaceId]);
    const row = rows.get(key) ?? {
      day: v.date,
      team: label.team,
      program: label.name,
      note: [v.usedBranch, v.usedSpaceName].filter(Boolean).join(' · '),
      values: Array<number>(14).fill(0),
    };
    for (const p of v.attendees) {
      const i = bucket(p);
      row.values[i] = (row.values[i] ?? 0) + 1;
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.program.localeCompare(b.program, 'ko') ||
      a.note.localeCompare(b.note, 'ko'),
  );
}
export { catalog, teams };
