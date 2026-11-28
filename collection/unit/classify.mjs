import { basename, extname } from 'node:path';
import { entityKey, normalizeEntity, stableId } from '../agent/contracts.mjs';

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const identity =
  /(?:^|[\n;；])\s*(型号|产品型号|产品编号|model|sku|企业名称|公司名称|company(?: name)?)\s*[:：]\s*([^\n;；]{1,200})/gimu;
const norm = (value) => value.normalize('NFKC').trim().toLocaleLowerCase('en-US');

function mentions(text, value) {
  if (value.length < 2) return false;
  // Identifier boundaries prevent A1 from matching A12; CJK labels can occur in prose.
  const pattern = /^[\x20-\x7e]+$/.test(value)
    ? `(?<![\\p{L}\\p{N}_-])${escape(value)}(?![\\p{L}\\p{N}_-])`
    : escape(value);
  return new RegExp(pattern, 'iu').test(text);
}

/** Recognition proposes identity only. It cannot confirm knowledge or create entities. */
export function classifySource({ source, parsed, entities }) {
  const segments = parsed?.segments ?? [];
  const regions = new Map();
  for (const segment of segments) {
    const key =
      segment.structure?.region_id ??
      (segment.locator?.page ? `page:${segment.locator.page}` : segment.id);
    if (!regions.has(key))
      regions.set(key, {
        id: key,
        locator: segment.locator,
        segment_ids: [],
        identities: [],
        preview: '',
      });
    const region = regions.get(key);
    region.segment_ids.push(segment.id);
    region.preview = `${region.preview}\n${segment.text}`.trim().slice(0, 600);
    for (const match of segment.text.matchAll(identity)) {
      const value = match[2].trim();
      if (!region.identities.includes(value)) region.identities.push(value);
    }
  }
  const cues = [];
  for (const segment of segments) {
    for (const match of segment.text.matchAll(identity)) {
      cues.push({
        type: /型号|编号|model|sku/i.test(match[1]) ? 'product' : 'company',
        value: match[2].trim(),
        evidence: { segment_id: segment.id, quote: match[0].trim(), locator: segment.locator },
      });
    }
  }
  const candidates = [];
  const title = basename(source.filename, extname(source.filename));
  for (const input of entities) {
    const entity = normalizeEntity(input);
    const names = [...new Set([entity.id, entity.label, ...(input.aliases ?? [])])];
    const explicit = cues.filter(
      (cue) => cue.type === entity.type && names.some((name) => norm(name) === norm(cue.value)),
    );
    const evidence = segments
      .filter((segment) => names.some((name) => mentions(segment.text, name)))
      .slice(0, 3)
      .map((segment) => ({
        segment_id: segment.id,
        quote: segment.text.slice(0, 1000),
        locator: segment.locator,
      }));
    const titleMatch = names.some((name) => norm(name) === norm(title));
    if (explicit.length || evidence.length || titleMatch)
      candidates.push({
        entity,
        confidence: explicit.length ? 0.98 : titleMatch ? 0.85 : 0.55,
        explicit: explicit.length > 0,
        evidence: explicit.length ? explicit.map((cue) => cue.evidence).slice(0, 3) : evidence,
      });
  }
  const suggested = cues.filter(
    (cue) =>
      !entities.some(
        (entity) =>
          entity.type === cue.type &&
          [entity.id, entity.label, ...(entity.aliases ?? [])].some(
            (name) => norm(name) === norm(cue.value),
          ),
      ),
  );
  const suggestedEntities = [
    ...new Map(
      suggested.map((cue) => {
        const entity = {
          type: cue.type,
          id: cue.type === 'product' ? cue.value : `company-${stableId(cue.value).slice(0, 12)}`,
          label: cue.value,
        };
        return [entityKey(entity), { entity, aliases: [], evidence: [cue.evidence] }];
      }),
    ).values(),
  ].slice(0, 20);
  const automatic =
    parsed?.status === 'ready' &&
    candidates.length === 1 &&
    candidates[0].explicit &&
    suggestedEntities.length === 0;
  return {
    source_id: source.source_id,
    revision: source.revision,
    filename: source.filename,
    status: automatic ? 'recognized' : 'pending',
    reason: automatic
      ? '资料中的明确身份字段与已登记对象一致。'
      : candidates.length > 1 || suggestedEntities.length > 1
        ? '资料涉及多个对象，请确认本次学习的归属。'
        : suggestedEntities.length
          ? '发现新的企业名称或产品型号，等待登记确认。'
          : !segments.length
            ? '资料尚未读出文字，需要补充材料或配置解析服务后归类。'
            : '身份线索不足，请选择企业或产品；识别结果不会自动创建知识。',
    candidates,
    suggested_entities: suggestedEntities,
    regions: [...regions.values()].slice(0, 200),
    entity: automatic ? candidates[0].entity : null,
  };
}
