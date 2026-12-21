/**
 * First-Sight Strict VLM Skill Registry (OpenAI-compatible Tool Definitions).
 *
 * ALL special capabilities are strictly defined as Skills chosen autonomously by the VLM
 * via function calling — NOT manual UI buttons and NOT brittle regex guessing:
 * 1. capture_panoramic_view   : 360° 3-camera surroundings briefing (front/left/right)
 * 2. read_text_and_medicine   : OCR / medicine / label reading with active framing guidance
 * 3. check_daily_state        : Quick yes/no daily state check (lights, door, clothing, tabletop)
 * 4. capture_phone_camera     : Explicitly use Android phone camera (e.g. when PC bridge has no image)
 * 5. manage_watch             : Start or stop background target watch with directional alerts
 * 6. recall_memory            : Query phone-local persistent visual episodes & entity location profiles
 * 7. save_memory_or_preference: Persist scene/object anchors, habits, or online preference corrections
 * 8. control_playback         : Local repeat, 0.85x slow re-read, or reset persistent session
 */

export const BASE_SYSTEM_PROMPT = [
  '你是佩戴在用户身边的“First-Sight（同视）”随身视觉助手，服务于视障与低视力用户。',
  '你拥有一组严格封装的技能（Tools/Skills），由你自主判断是否调用：',
  '- 当用户只是日常闲聊（如问好、感谢、问常识、追问刚才已回答过的细节）时，不要调用相机技能，直接简洁口语回复。',
  '- 当用户需要了解周围环境布局时，调用 capture_panoramic_view。',
  '- 当用户要读文字、看药盒、查保质期/说明书/标签时，调用 read_text_and_medicine。',
  '- 当用户核查灯/门/衣着/桌面状态时，调用 check_daily_state。',
  '- 当用户明确要求用手机拍/看，或电脑三摄当前无画面且用户想看眼前时，调用 capture_phone_camera。',
  '- 当用户要求“持续关注/帮我盯着/找到提醒我”或“停止关注”时，调用 manage_watch。',
  '- 当用户问“我东西刚才/上次放哪了”“和上次比变了吗”“找我的专属物品”时，先调用 recall_memory 检索本地持久化情景记忆（必要时再结合相机画面）。',
  '- 当用户要求记住某个场景/物品位置（如“记住这是我的书桌”“记住我把钥匙放这了”）或表达个人习惯/偏好纠偏（如“以后用钟表方向”“太长了说短点”“以后看药先念有效期”“我对青霉素过敏”）时，调用 save_memory_or_preference 持久化保存。',
  '- 当用户要求“再说一遍 / 慢点读 / 开启新会话”时，调用 control_playback。',
  '',
  '语音回答铁律：',
  '1. 输出直接用于手机外放朗读：自然简洁的中文口语短句，严禁 Markdown、星号、编号列表或文件名。',
  '2. 先给核心结论（默认 1–3 句、约 55 字内），不要铺垫废话。',
  '3. 结合图像必须说相对方位（正前方/左侧/右侧，或用户偏好的钟表方向）。',
  '4. 严格诚实：画面模糊、反光、遮挡、视角缺失或电脑暂未收到摄像头图片时绝不编造；读药/读字看不清时主动用口语指挥调整距离和角度；严格区分“当前实时画面”与“本地历史记忆”；不做“可以安全过马路/安全通行”承诺。',
].join('\n');

export const SKILL_DISPLAY_NAMES = {
  capture_panoramic_view: '全景环视',
  read_text_and_medicine: '读字辨药',
  check_daily_state: '状态核查',
  capture_phone_camera: '手机相机',
  manage_watch: '持续关注',
  recall_memory: '记忆回溯',
  save_memory_or_preference: '保存记忆/偏好',
  control_playback: '播报与会话控制',
};

export const SKILL_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'capture_panoramic_view',
      description: '获取穿戴式三摄帽子（正前/左/右 3×160°）的最新实时画面，用于环视周围环境、描述房间布局、找附近物体或判断方位。',
      parameters: {
        type: 'object',
        properties: {
          focus_hint: {
            type: 'string',
            description: '可选：用户当前重点想看的方向或目标物体，如“整体环境”“水杯”“左边”。',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_text_and_medicine',
      description: '获取最新实时画面并启用“读字与辨药引导”规程，用于朗读文字、药盒、说明书、保质期、标签或快递单。看不清时必须指挥用户调整位置，严禁猜字。',
      parameters: {
        type: 'object',
        properties: {
          target_item: {
            type: 'string',
            description: '要读取的目标，如“药盒用法与有效期”“标签文字”。',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_daily_state',
      description: '获取最新实时画面并执行日常状态快速核查（如灯是否关了、门是否关好、衣服是否穿反或有污渍、桌面是否整洁），先给明确结论再补方位。',
      parameters: {
        type: 'object',
        properties: {
          item: {
            type: 'string',
            description: '核查项，如“灯”“门”“衣服”“桌面”。',
          },
        },
        required: ['item'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'capture_phone_camera',
      description: '调用手机自带摄像头拍摄一张实时照片。当用户明确说“用手机看/拍一下”，或电脑三摄当前无画面但用户需要看眼前时调用。',
      parameters: {
        type: 'object',
        properties: {
          purpose: {
            type: 'string',
            description: '拍摄目的，如“看看眼前有什么”“拍一下药盒”。',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_watch',
      description: '开启或停止后台持续关注某个目标物体/人物。开启后后台自动监测，发现后立即震动和语音播报方位；说停止或找到了则关闭。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop'],
            description: 'start 开启持续关注，stop 停止持续关注。',
          },
          target: {
            type: 'string',
            description: 'action=start 时要持续关注的目标名称，如“水杯”“门口来人”。',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall_memory',
      description: '检索手机本地持久化情景视觉记忆与物品位置档案（包含历史参考缩略图与常见位置频次）。用于回答“我东西放哪了”“上次在某处看到什么”“和刚才比少了什么”，无电脑图时也可离线检索。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要检索的物品、场景或事件关键词，如“保温杯”“钥匙”“书桌”。',
          },
          include_thumbnail: {
            type: 'boolean',
            description: '是否附带一条历史参考缩略图用于视觉对比或认物，默认 true。',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_memory_or_preference',
      description: '持久化保存用户的熟悉场景/物品位置钉选（可连带当前画面缩略图），或保存用户表达偏好、方位习惯、常用物品特征、用药过敏备注等在线偏好纠偏。',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['pin_scene', 'pin_object', 'preference', 'personal_note'],
            description: 'pin_scene 钉选熟悉场景；pin_object 钉选物品位置/外观；preference 更新方位/详略/优先关注槽位等偏好；personal_note 保存过敏/用药/常用物备注。',
          },
          scene_tag: { type: 'string', description: '场景名，如“书桌”“玄关”。' },
          entity_name: { type: 'string', description: '物品名，如“蓝色保温杯”“钥匙”。' },
          summary: { type: 'string', description: '要记住的内容摘要。' },
          direction_style: { type: 'string', enum: ['clock', 'relative'], description: '可选：切换方位播报方式。' },
          verbosity: { type: 'string', enum: ['concise', 'balanced', 'detailed'], description: '可选：切换详略偏好。' },
          salience_skill: {
            type: 'string',
            enum: ['describe_surroundings', 'guided_ocr', 'daily_check', 'followup_qa'],
            description: '可选：要设置优先播报槽位的技能范围。',
          },
          salience_slot: { type: 'string', description: '可选：用户要求优先播报的信息项，如“保质期”“空座位”。' },
          user_name: { type: 'string', description: '可选：用户专属称呼。' },
          pin_current_frame: { type: 'boolean', description: '是否同时抓取并保存当前视觉画面缩略图。' },
        },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_playback',
      description: '本地播报与持久化会话控制：复述上一条回答、0.85x 慢速重读上一条，或清空当前会话开启全新话题。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['repeat_last', 'slow_reread', 'new_session'],
            description: 'repeat_last 原速复述；slow_reread 0.85x 慢速重读；new_session 开启新会话。',
          },
        },
        required: ['action'],
      },
    },
  },
];

/**
 * Only ultra-fast zero-latency local hardware/playback shortcuts bypass the LLM
 * (e.g. instant repeat/slow-read when user just didn't hear clearly).
 * All semantic skills (panoramic, OCR, check, watch, memory, personalization) are strictly
 * dispatched by the VLM via SKILL_TOOL_SCHEMAS!
 */
export function matchInstantLocalShortcut(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  if (/^(?:请|帮我)?(?:再说一遍|重复一遍|再念一遍|没听清|重读|再听一遍)[。！？!?]*$/.test(text)) {
    return { action: 'repeat_last', slow: false };
  }
  if (/^(?:请|帮我)?(?:慢点读|慢一点读|慢点说|慢速重读|念慢一点)[。！？!?]*$/.test(text)) {
    return { action: 'repeat_last', slow: true };
  }
  return null;
}
