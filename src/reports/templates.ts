import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { AppException } from '../common/app-exception';

const folder = process.env.SJYC_REPORT_DIR || join(process.cwd(), 'assets', 'report-templates');
const schema = z.object({
  teams: z.array(z.string().min(1)).length(5),
  catalog: z
    .array(
      z.object({
        name: z.string().min(1),
        team: z.number().int().min(0).max(4),
        goal: z.number().nonnegative(),
        row: z.number().int().min(16).max(94),
        teamRow: z.number().int().min(12).max(91),
        enabled: z.boolean(),
      }),
    )
    .length(79),
});
export const fallbackProgram = '시설 이용';
const fallback = {
  teams: [],
  catalog: [{ name: fallbackProgram, team: 2, goal: 0, row: 85, teamRow: 30, enabled: true }],
};
// 공개 저장소에는 센터의 연간 목표, 사업 명단과 엑셀 양식을 포함하지 않는다.
export const configured = ['catalog.json', 'daily.zip', 'integrated.zip'].every((file) =>
  existsSync(join(folder, file)),
);
export const { teams, catalog } = configured
  ? schema.parse(JSON.parse(readFileSync(join(folder, 'catalog.json'), 'utf8')))
  : fallback;

export function readTemplate(format: 'daily' | 'integrated') {
  if (!configured)
    throw new AppException(
      'NOT_CONFIGURED',
      '센터 엑셀 양식이 준비되지 않았습니다. 서버 관리자에게 문의해 주세요.',
    );
  return unzipSync(readFileSync(join(folder, format + '.zip')));
}
