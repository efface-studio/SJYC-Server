import { crc32, deflateRaw } from 'node:zlib';
import { strFromU8, strToU8, Zip, type Unzipped, type ZipInputFile } from 'fflate';

// 센터가 제공한 고정 서식에서 값만 바꾼다. 스타일, 인쇄, 시트 보호와 공유 수식은 그대로 둔다.
export const worksheet = (index: number) => 'xl/worksheets/sheet' + index + '.xml';
// 한 요청에서 일자별로 워커 30개를 만들지 않도록 Node 공용 스레드 풀을 사용한다.
export function pack(book: Unzipped) {
  return new Promise<Buffer>((resolve, reject) => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((error, out, final) => {
      if (error) return reject(error);
      parts.push(out);
      if (final) resolve(Buffer.concat(parts));
    });
    for (const [filename, input] of Object.entries(book)) {
      const part: ZipInputFile = { filename, size: input.length, crc: crc32(input), compression: 8 };
      zip.add(part);
      deflateRaw(input, { level: 3 }, (error, data) => {
        if (error) {
          zip.terminate();
          reject(error);
          return;
        }
        part.ondata?.(null, data, true);
      });
    }
    zip.end();
  });
}
export function updatePart(book: Unzipped, part: string, render: (value: string) => string) {
  book[part] = strToU8(render(strFromU8(book[part]!)));
}
export const serial = (date: string) => Date.parse(date + 'T00:00:00Z') / 86400000 + 25569;
// XML 1.0에서 금지된 제어 문자와 짝이 없는 서로게이트를 제거한다.
export const escapeCell = (value: string) =>
  Array.from(value)
    .filter((ch) => {
      const code = ch.codePointAt(0)!;
      return (
        code === 9 ||
        code === 10 ||
        code === 13 ||
        (code >= 32 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        code >= 0x10000
      );
    })
    .join('')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
export type Value = string | number | null;
export function column(index: number): string {
  return (
    (index > 26 ? column(Math.floor((index - 1) / 26)) : '') + String.fromCharCode(65 + ((index - 1) % 26))
  );
}
export class Fill {
  readonly cells = new Map<string, Value>();
  row(row: number, start: number, values: Value[]) {
    values.forEach((value, i) => this.cells.set(column(start + i) + row, value));
  }
  set(address: string, value: Value) {
    this.cells.set(address, value);
  }
  render(xml: string) {
    const filled = xml.replace(
      /<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
      (raw, addr: string, attributes: string, body = '') => {
        if (!this.cells.has(addr)) return raw;
        const value = this.cells.get(addr);
        this.cells.delete(addr);
        const attr = attributes.replace(/ t="[^"]*"/, '');
        const tag = '<c r="' + addr + '"' + attr;
        const formula = body.match(/<f(?:\s[^>]*?)?(?:\/>|>[\s\S]*?<\/f>)/)?.[0] ?? '';
        if (value == null) return tag + '/>';
        if (typeof value === 'string') {
          if (formula) return tag + ' t="str">' + formula + '<v>' + escapeCell(value) + '</v></c>';
          return tag + ' t="inlineStr"><is><t>' + escapeCell(value) + '</t></is></c>';
        }
        return tag + '>' + formula + '<v>' + value + '</v></c>';
      },
    );
    if (this.cells.size)
      throw new Error('보고서 양식에 셀이 없습니다. ' + [...this.cells.keys()].slice(0, 4).join(', '));
    return filled;
  }
}
