import { KnowledgeError, normalizeEntity, requireText } from '../agent/contracts.mjs';

function requirement(
  field,
  label,
  priority,
  question,
  why,
  requested_materials,
  documentary = false,
) {
  return {
    field,
    label,
    priority,
    question,
    why,
    requested_materials,
    ...(documentary ? { evidence_required: true } : {}),
  };
}

const company = [
  requirement(
    'company.display_name',
    '企业名称',
    100,
    '请确认企业对外使用的名称；如与营业执照名称不同，请一并说明。',
    '用于关联同一企业的不同资料和称呼。',
    ['企业简介', '企业名称说明'],
  ),
  requirement(
    'company.business_scope',
    '主营业务',
    95,
    '企业主要提供哪些产品或加工服务？请区分自有生产、外协和贸易业务。',
    '业务范围需要明确边界，不能把目录示例视为自有生产能力。',
    ['企业简介', '产品或服务目录'],
  ),
  requirement(
    'company.legal_name',
    '经营主体',
    90,
    '实际签约或经营主体的法定名称是什么？与品牌、工厂名称有什么关系？',
    '避免将品牌、工厂和签约主体混为一体。',
    ['营业执照', '主体关系说明'],
  ),
  requirement(
    'company.location',
    '经营地点',
    70,
    '企业办公室和实际生产地点分别在哪里？请说明各地点承担的业务。',
    '办公地址不能直接证明该地点具备制造设施。',
    ['地址说明', '工厂或办公场所资料'],
  ),
  requirement(
    'company.business_model',
    '合作方式',
    65,
    '企业提供自有品牌、OEM、ODM、来料加工或哪些其他合作方式？请注明适用范围。',
    '合作方式可能仅适用于部分产品或工艺。',
    ['合作方式说明', '典型业务资料'],
  ),
];

const product = [
  requirement(
    'product.model',
    '产品型号',
    100,
    '这个产品的型号或内部编号是什么？请说明对应版本。',
    '用于关联同一产品，避免不同型号或版本的资料混用。',
    ['型号标签', '产品目录'],
  ),
  requirement(
    'product.name',
    '产品名称',
    95,
    '这个产品的正式名称是什么？如有内部简称或旧名称，请一并说明。',
    '用于区分产品名称与型号，并识别历史称呼。',
    ['产品名称说明', '目录对应页面'],
  ),
  requirement(
    'product.material',
    '材质成分',
    90,
    '这个型号使用什么材质或成分？请保留比例、涂层和不同版本的区别。',
    '材质不能从外观推断，条件和成分比例需要一并保留。',
    ['材质规格表', '成分标签', '材质说明'],
  ),
  requirement(
    'product.specifications',
    '技术规格',
    85,
    '请提供关键尺寸、性能或技术参数，注明单位、范围、测试条件和适用版本。',
    '参数必须与单位、条件和版本一起使用。',
    ['技术规格表', '画册参数页'],
  ),
  requirement(
    'product.moq',
    '起订量',
    60,
    '这个型号的起订量是多少？请注明单位，以及颜色、规格或定制条件是否影响起订量。',
    '包装数量或历史订单数量不能代替适用的起订条件。',
    ['起订条件说明', '报价资料'],
  ),
  requirement(
    'product.lead_time',
    '交期',
    55,
    '请区分现货、样品和量产交期，注明计时起点、数量条件和适用版本。',
    '交期依赖订单条件，不能直接沿用其他型号或旧订单。',
    ['交付条件说明', '生产安排资料'],
  ),
];

const definitions = [
  {
    id: 'company.overview',
    entity_type: 'company',
    label: '企业概况',
    description: '确认经营主体、业务范围、地点和合作方式。',
    requirements: company,
  },
  {
    id: 'company.manufacturing',
    entity_type: 'company',
    label: '制造能力',
    description: '在企业概况上补全制造与供应产品、工艺、设施、产能、质量管理和认证资料。',
    requirements: [
      ...company,
      requirement(
        'company.manufactured_products',
        '制造产品与范围',
        92,
        '企业实际制造哪些产品？请列出型号或产品编号、适用版本及自有生产环节，并说明外协、外购和不负责的部分；没有自有制造请明确说明。',
        '制造关系需要明确对应产品和实际负责范围，不能从目录、供应或贸易关系推断整件产品由本企业制造。',
        ['制造产品清单', '产品与工厂对应说明', '生产及外协范围说明'],
      ),
      requirement(
        'company.supplied_products',
        '供应产品与范围',
        88,
        '企业供应哪些产品？请列出型号或产品编号、适用版本及供应条件，并区分自制、外购、代理或贸易产品；无法供应的版本也请说明。',
        '供应关系与制造关系分别确认，产品范围和限制条件需与具体编号对应。',
        ['供应产品目录', '供应范围与限制说明', '代理或合作资料'],
      ),
      requirement(
        'company.manufacturing_process',
        '制造工艺',
        90,
        '企业有哪些制造工艺？请逐项说明自有或外协、工艺限制和适用产品。',
        '工艺名称本身不能证明其由企业内部完成。',
        ['工艺流程', '车间资料', '外协边界说明'],
      ),
      requirement(
        'company.facility',
        '生产设施',
        85,
        '请说明生产设施、主要设备和所在地点，并区分自有、租赁或合作设施。',
        '设施的使用关系和能力边界需要明确。',
        ['设备清单', '场地说明', '车间照片'],
      ),
      requirement(
        'company.production_capacity',
        '生产能力',
        80,
        '主要产品或工序的产能是多少？请注明单位、周期、班次、瓶颈和测算条件。',
        '产能数字需要与产品范围和时间条件对应。',
        ['产能说明', '生产记录或能力表'],
      ),
      requirement(
        'company.quality_control',
        '质量控制',
        75,
        '有哪些来料、过程和出货检验？请说明项目、标准、抽样范围和负责环节。',
        '质量口号不能代替具体的检验流程和适用标准。',
        ['检验流程', '检验记录或标准'],
      ),
      requirement(
        'company.certification',
        '认证资料',
        70,
        '请提供认证名称、持有人、覆盖范围、编号和有效期；若无认证，请明确说明。',
        '记录认证声明及其证据，不自动认定证书有效或覆盖所有产品。',
        ['证书或查询记录', '适用范围说明'],
        true,
      ),
      requirement(
        'company.capability',
        '能力边界',
        65,
        '有哪些可定制项目、必须满足的前提和无法承接的工艺或订单？',
        '同时记录能力与限制，避免只保留正向描述。',
        ['定制能力表', '限制条件说明'],
      ),
    ],
  },
  {
    id: 'product.core',
    entity_type: 'product',
    label: '产品基础',
    description: '确认型号、名称、材质、规格、起订量和交期。',
    requirements: product,
  },
  {
    id: 'product.commercial',
    entity_type: 'product',
    label: '产品商务',
    description: '在产品基础上补全报价条件、付款、样品、包装和定制范围。',
    requirements: [
      ...product,
      requirement(
        'product.price_terms',
        '报价条件',
        80,
        '报价使用什么币种、计价单位和贸易条件？请注明数量阶梯、税费及有效期限。',
        '单独的价格数字不能用于承诺报价。',
        ['当前报价单', '报价条件说明'],
      ),
      requirement(
        'product.payment_terms',
        '付款条件',
        75,
        '该产品适用哪些付款方式、付款节点和例外条件？',
        '付款条件可能因客户或订单类型不同。',
        ['付款条件说明', '适用合同条款'],
      ),
      requirement(
        'product.packaging',
        '包装与出货',
        70,
        '请提供单件和外箱包装、装箱数量、尺寸重量及特殊运输要求，注明单位。',
        '装箱数量与起订量不同，运输数据需要对应具体包装版本。',
        ['包装规格', '装箱单示例'],
      ),
      requirement(
        'product.sample_policy',
        '样品政策',
        65,
        '是否可提供样品？请说明样品费用、数量限制、交期和退还或抵扣条件。',
        '样品承诺需要明确费用和适用条件。',
        ['样品政策', '样品报价说明'],
      ),
      requirement(
        'product.customization',
        '定制范围',
        65,
        '该型号支持哪些定制？请说明最小数量、打样、费用、交期及不能修改的部分。',
        '定制能力不能直接沿用企业其他产品的能力。',
        ['定制选项表', '定制限制说明'],
      ),
    ],
  },
  {
    id: 'product.application',
    entity_type: 'product',
    label: '产品应用',
    description: '在产品基础上补全应用、兼容性、安装、使用条件和认证声明。',
    requirements: [
      ...product,
      requirement(
        'product.application',
        '应用场景',
        85,
        '该型号适合哪些具体用途？请说明使用对象、环境和明确不适用的场景。',
        '应用需要保留限制条件，不能把案例扩展为普遍适用性。',
        ['使用说明', '应用案例'],
      ),
      requirement(
        'product.compatibility',
        '兼容条件',
        80,
        '需要匹配哪些接口、设备、耗材或系统？请注明兼容版本与不兼容项。',
        '外观或接口相似不能证明兼容。',
        ['接口规格', '兼容清单'],
      ),
      requirement(
        'product.operating_conditions',
        '使用条件',
        75,
        '请提供温湿度、负载、供电或其他使用条件，并区分推荐范围和极限值。',
        '参数只有在适用条件下才有意义。',
        ['操作说明', '使用环境规格'],
      ),
      requirement(
        'product.installation',
        '安装与维护',
        70,
        '安装、保养和维护有哪些步骤、配件要求及注意事项？',
        '交付后的使用要求需要与具体产品版本对应。',
        ['安装手册', '维护说明'],
      ),
      requirement(
        'product.certification',
        '产品认证声明',
        65,
        '该型号有哪些认证或检测声明？请提供证书或报告、型号覆盖范围及有效期；没有也请明确说明。',
        '企业证书不能自动视为该型号获得认证，报告也不自动等于认证。',
        ['该型号的证书或检测报告', '适用范围说明'],
        true,
      ),
    ],
  },
];

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export const KNOWLEDGE_PROFILES = freeze(definitions);
export const DEFAULT_KNOWLEDGE_PROFILES = Object.freeze({
  company: 'company.overview',
  product: 'product.core',
});

export function listKnowledgeProfiles({ type } = {}) {
  if (type !== undefined && !['company', 'product'].includes(type))
    throw new KnowledgeError('INVALID_ENTITY', 'Profile type must be company or product');
  return structuredClone(
    KNOWLEDGE_PROFILES.filter((profile) => !type || profile.entity_type === type),
  );
}

export function getKnowledgeProfile(profileId) {
  const id = requireText(profileId, 'profileId', 100);
  const profile = KNOWLEDGE_PROFILES.find((item) => item.id === id);
  if (!profile) throw new KnowledgeError('PROFILE_NOT_FOUND', 'Unknown knowledge profile');
  return structuredClone(profile);
}

export function requirementsForProfile({ entity: input, profileId } = {}) {
  const entity = normalizeEntity(input);
  const profile = getKnowledgeProfile(profileId ?? DEFAULT_KNOWLEDGE_PROFILES[entity.type]);
  if (profile.entity_type !== entity.type)
    throw new KnowledgeError('PROFILE_ENTITY_MISMATCH', 'Select a profile for this entity type');
  return profile.requirements;
}
