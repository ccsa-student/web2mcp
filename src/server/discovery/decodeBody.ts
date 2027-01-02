const PRESCAN_BYTES = 8192;
const CHARSET_RE = /charset\s*=\s*["']?([^"';,\s]+)/i;

function knownEncoding(label: string | undefined): string | undefined {
  if (!label) return undefined;
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
}

function statedInPage(head: string, isHtml: boolean): string | undefined {
  const markup = isHtml ? head.replace(/<!--[^]*?(?:-->|$)/g, '').replace(/<script\b[^>]*>[^]*?(?:<\/script\s*>|$)/gi, '') : '';
  const labels: Array<string | undefined> = [];
  for (const [tag] of markup.matchAll(/<meta[\s/](?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = new Map(
      [...tag.matchAll(/([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map(
        ([, name, double, single, bare]) => [name.toLowerCase(), double ?? single ?? bare],
      ),
    );
    const pragma = attributes.get('http-equiv')?.toLowerCase() === 'content-type';
    labels.push(attributes.get('charset') ?? (pragma ? CHARSET_RE.exec(attributes.get('content') ?? '')?.[1] : undefined));
  }
  labels.push(/^<\?xml\s[^>]*?\bencoding\s*=\s*["']([^"']+)["']/.exec(head)?.[1]);
  const found = labels.map(knownEncoding).find(Boolean);
  return found?.startsWith('utf-16') ? 'utf-8' : found;
}

function encodingOf(head: Uint8Array, contentType: string): string {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  const stated = knownEncoding(CHARSET_RE.exec(contentType)?.[1]);
  if (stated) return stated;
  const type = contentType.split(';')[0].trim().toLowerCase();
  const isHtml = type === '' || type === 'text/html';
  if (!isHtml && !type.includes('xml')) return 'utf-8';
  return statedInPage(Buffer.from(head.subarray(0, PRESCAN_BYTES)).toString('latin1'), isHtml) ?? 'utf-8';
}

export function bodyDecoder(contentType: string) {
  let held = Buffer.alloc(0);
  let decoder: InstanceType<typeof TextDecoder> | undefined;
  const start = (): string => {
    decoder = new TextDecoder(encodingOf(held, contentType));
    return decoder.decode(held, { stream: true });
  };
  return {
    write(chunk: Uint8Array): string {
      if (decoder) return decoder.decode(chunk, { stream: true });
      held = Buffer.concat([held, chunk]);
      return held.length < PRESCAN_BYTES ? '' : start();
    },
    end(): string {
      const rest = decoder ? '' : start();
      return rest + decoder!.decode();
    },
  };
}
