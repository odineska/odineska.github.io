/** Developer-only tooling. The deployed site remains static (no Node/FFmpeg). */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

type Chapter = { startSeconds: number; interface: string };
type Clip = {
  id: string;
  basename: string;
  source: string;
  title: string;
  description: string;
  posterAtSeconds: number;
  chapters?: Chapter[];
  /** Override collection default if this clip's actual capture environment differs. */
  environment?: Record<string, unknown>;
};
type Asset = { bytes: number; sha256: string };
type Demo = Omit<Clip,'source'> & {
  durationSeconds: number; width: number; height: number; audio: false;
  files: Record<'mp4'|'gif'|'webp',Asset>;
};
type Manifest = { recorded: string; environment: Record<string,unknown>; demos: Demo[] };
type Input = { recorded: string; environment?: Record<string,unknown>; demos: Clip[] };
type FFProbe = {
  format: { duration: string };
  streams: { codec_type: string; codec_name: string; pix_fmt: string; width: number; height: number }[];
};

const root = fileURLToPath(new URL('../',import.meta.url));
const guide = 'eska/docs/index.html';
const editorGuide = 'eska/docs/explorer/index.html';
const pages = [guide,'index.html','eska/index.html'] as const;
const slug = /^[a-z][a-z0-9-]*$/;
const html = (value:string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const requireTrue = (ok: unknown,message: string): void => { if (!ok) throw new Error(message); };
const asset = (path: string):Asset => {
  const bytes = readFileSync(path);
  return {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
};
function run(tool:string,args:string[]):string {
  const result = spawnSync(tool,args,{encoding:'utf8',maxBuffer:2**20});
  if (result.error || result.status !== 0) throw new Error(`${tool} failed: ${result.error ?? result.stderr}`);
  return result.stdout;
}
function video(path:string):Pick<Demo,"durationSeconds"|"width"|"height"|"audio"> {
  const probe = JSON.parse(run('ffprobe',['-v','error','-show_entries','stream=codec_type,codec_name,pix_fmt,width,height:format=duration','-of','json',path])) as FFProbe;
  const [main] = probe.streams;
  requireTrue(probe.streams.length === 1 && main?.codec_type === 'video' && main.codec_name === 'h264'
    && main.pix_fmt === 'yuv420p' && main.width > 0 && main.height > 0, 'Expected exactly one H.264/yuv420p video stream without audio');
  const durationSeconds = Number(Number(probe.format.duration).toFixed(3));
  requireTrue(Number.isFinite(durationSeconds) && durationSeconds > 0, 'Invalid video duration');
  return {durationSeconds,width:main!.width,height:main!.height,audio:false};
}
function verifyFastStart(path:string) {
  const bytes = readFileSync(path);
  let moov = false;
  for (let offset=0;offset+8<=bytes.length;) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii',offset+4,offset+8);
    if (size === 1) {
      requireTrue(offset+16<=bytes.length,'Truncated MP4 box');
      size = Number(bytes.readBigUInt64BE(offset+8));
    } else if (size === 0) size = bytes.length-offset;
    requireTrue(size>=8 && size<=bytes.length-offset,'Invalid MP4 box');
    if (type === 'moov') moov = true;
    if (type === 'mdat') {
      requireTrue(moov,'MP4 is not fast-start: moov must precede mdat');
      return;
    }
    offset+=size;
  }
  throw new Error('MP4 has no media data box');
}
function figure(demo:Demo, id:string, file:string, folder:string):string {
  const assets = relative(dirname(join(root,file)),folder).split(sep).join('/');
  const path = `${assets.startsWith('.') ? assets : './'+assets}/${demo.basename}`;
  const title = html(demo.title), description = html(demo.description);
  const duration = Math.round(demo.durationSeconds);
  return `<figure class="doc-screenshot demo-figure" id="${id}">
  <video class="demo-video" controls muted playsinline preload="none" width="${demo.width}" height="${demo.height}" poster="${path}.webp" aria-label="${title}" aria-describedby="${id}-caption">
    <source src="${path}.mp4" type="video/mp4">
    <a href="${path}.mp4">${title} (MP4)</a>
  </video>
  <figcaption id="${id}-caption">${description} <a href="${path}.mp4">MP4 без звука, ${duration} с</a>.</figcaption>
</figure>`;
}
const configPath = process.argv[2] ? resolve(process.argv[2]) : '';
requireTrue(configPath, 'Usage: node scripts/update-screencasts.mts <recording-plan.json>');
const input = JSON.parse(readFileSync(configPath,'utf8')) as Input;
requireTrue(/^\d{4}-\d{2}-\d{2}$/.test(input.recorded) && input.recorded >= '2026-12-11',
  'Use a new date-stamped collection (existing collections are historical)');
requireTrue(Array.isArray(input.demos) && input.demos.length > 0, 'No clips in the plan');
const folder = join(root,'assets/demos',input.recorded);
const manifestFile = join(folder,'manifest.json');
const prior = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile,'utf8')) as Manifest : undefined;
const manifest:Manifest = {recorded:input.recorded,environment:input.environment ?? prior?.environment ?? {},demos:[...prior?.demos ?? []]};
const scratch = mkdtempSync(join(root,'.demo-build-'));
const changed = new Map<string,string>();
function change(file:string, update:(source:string)=>string) {
  const current = changed.get(file) ?? readFileSync(join(root,file),'utf8');
  changed.set(file,update(current));
}
try {
  const seen = new Set<string>();
  for (const clip of input.demos) {
    const {id,basename,title,description,posterAtSeconds,chapters,environment} = clip;
    requireTrue(slug.test(id) && slug.test(basename) && !seen.has(id) && typeof title === 'string' && title.trim()
      && typeof description === 'string' && description.trim(), 'Clip needs unique id, valid basename, title and description');
    seen.add(id);
    requireTrue(!manifest.demos.some(item=>item.id !== id && item.basename === basename), 'Basename reused by another demo');
    const master = resolve(dirname(configPath),clip.source);
    const output = join(scratch,basename);
    const probed = video(master);
    requireTrue(typeof posterAtSeconds === 'number' && posterAtSeconds >= 0 && posterAtSeconds < probed.durationSeconds,'Poster timestamp is outside the clip');
    if (chapters) chapters.forEach((chapter,i) => requireTrue(typeof chapter.interface === 'string'
      && Number.isFinite(chapter.startSeconds) && chapter.startSeconds >= 0 && chapter.startSeconds < probed.durationSeconds
      && (i === 0 ? chapter.startSeconds === 0 : chapter.startSeconds > chapters[i-1]!.startSeconds),'Invalid chapter times'));
    const ff = ['-hide_banner','-loglevel','error','-nostdin','-threads','1'];
    run('ffmpeg',[...ff,'-i',master,'-map','0:v:0','-c','copy','-movflags','+faststart',output+'.mp4']);
    verifyFastStart(output+'.mp4');
    const encoded = video(output+'.mp4');
    requireTrue(Math.abs(encoded.durationSeconds-probed.durationSeconds)<=0.001,'Remux changed the video duration');
    run('ffmpeg',[...ff,'-ss',String(posterAtSeconds),'-i',output+'.mp4','-frames:v','1','-c:v','libwebp','-quality','83',output+'.webp']);
    run('ffmpeg',[...ff,'-filter_complex_threads','1','-i',output+'.mp4','-filter_complex',
      'fps=8,scale=min(1000\\,iw):-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle',
      '-loop','0',output+'.gif']);
    run('ffmpeg',[...ff,'-i',output+'.mp4','-f','null','-']);
    const demo:Demo = {...encoded,id,basename,title,description,posterAtSeconds,...(chapters ? {chapters} : {}),...(environment ? {environment} : {}),
      files:{mp4:asset(output+'.mp4'),gif:asset(output+'.gif'),webp:asset(output+'.webp')}};
    const index = manifest.demos.findIndex(item=>item.id === id);
    if (index >= 0) manifest.demos[index] = demo; else manifest.demos.push(demo);
    let used = 0;
    for (const page of pages) change(page, current => current.replaceAll(/<figure\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/figure>/g,(block,anchor:string)=>{
      if (!block.includes('/assets/demos/') || !block.includes('/'+basename+'.mp4')) return block;
      used++;
      return figure(demo,anchor,page,folder);
    }));
    if (!used && id === 'form-diff') {
      change(guide,current => {
        const anchor = '</figure>\n<h3 id="debug">';
        requireTrue(current.includes(anchor) && !current.includes('id="demo-form-diff"'),'Cannot find the stable SCM insertion point');
        return current.replace(anchor,'</figure>\n'+figure(demo,'demo-form-diff',guide,folder)+'\n<h3 id="debug">');
      });
      change(editorGuide,current => {
        const anchor = '<a href="../#demo-scm">Скринкаст о Git</a>';
        requireTrue(current.includes(anchor),'Cannot find the stable Explorer guide SCM video link');
        return current.replace(anchor,anchor+' · <a href="../#demo-form-diff">Сравнение форм в Explorer</a>');
      });
    } else requireTrue(used > 0,`No matching site video: ${id}/${basename}`);
  }
  // Existing versions and externally linked assets are never deleted.
  const link = `[Новые скринкасты Explorer](assets/demos/${input.recorded}/manifest.json)`;
  change('README.md',current => current.includes(link) ? current : current.replace(
    /^(\[Серия на демобазе[^\n]+)$/m,`$1\n\n${link}. У каждого ролика зафиксированы его длительность, размеры и контрольные суммы.`));
  mkdirSync(folder,{recursive:true});
  for (const clip of input.demos) for (const ext of ['mp4','gif','webp']) {
    const name = `${clip.basename}.${ext}`;
    renameSync(join(scratch,name),join(folder,name));
  }
  writeFileSync(manifestFile,JSON.stringify(manifest,null,2)+'\n');
  for (const [file,source] of changed) writeFileSync(join(root,file),source);
  process.stdout.write(`Updated ${input.demos.length} clips in ${relative(root,folder)}. Verify the Pages candidate before publishing.\n`);
} finally { rmSync(scratch,{recursive:true,force:true}); }
