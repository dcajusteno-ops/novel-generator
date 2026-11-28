/**
 * 名词替换词表的内置默认值（种子数据）。
 *
 * 这份表只用于「首次建库时写入 term_rule 表」和「没有任何自定义规则时的兜底」——
 * 实际生效的规则来自数据库（/settings/terms 页面可增删改），见 realia.ts。
 *
 * 命名原则：
 * 1. **不用谐音**。现实品牌一律换成虚构商标（华为→玄枢、微信→雁信），
 *    不用「华威」「威信」这类同音字替换——读起来像错别字，正文里很出戏。
 * 2. 国家/地区用读者一眼能懂的架空代称或古称（中国→华国、美国→鹰国、日本→樱花国），
 *    派生物件跟随国别走（日本料理→樱花国料理）。
 * 3. 星球用古称或通行代称（地球→蓝星、火星→荧惑、木星→岁星）。
 * 4. source 是正则源码（不带 flag），优先级「先长后短、先具体后笼统」；target 里的 $1 是捕获组引用。
 *
 * 改词表请在页面上改；这个文件只在建库 / 恢复内置默认 / 版本升级时生效。
 */

export interface BuiltinTerm {
  source: string;
  target: string;
  tag: string;
}

/** 内置词表版本。改了 BUILTIN_TERMS 就 +1，启动时会做一次合并升级（保留用户的自定义与开关）。 */
export const BUILTIN_TERMS_VERSION = 3;

export const BUILTIN_TERMS: BuiltinTerm[] = [
  /* ---------------------------------------------------------------- 国家与地区 */
  { source: "中华人民共和国", target: "华国", tag: "国家" },
  { source: "中国", target: "华国", tag: "国家" },
  { source: "华夏", target: "华国", tag: "国家" },
  { source: "美国", target: "鹰国", tag: "国家" },
  { source: "日本", target: "樱花国", tag: "国家" },
  { source: "俄罗斯|俄国", target: "熊国", tag: "国家" },
  { source: "英国|不列颠", target: "狮国", tag: "国家" },
  { source: "法国", target: "鸢国", tag: "国家" },
  { source: "德国", target: "汉斯国", tag: "国家" },
  { source: "韩国", target: "半岛国", tag: "国家" },
  { source: "朝鲜", target: "北半岛", tag: "国家" },
  { source: "印度", target: "象国", tag: "国家" },
  { source: "越南", target: "南越国", tag: "国家" },
  { source: "泰国", target: "暹罗", tag: "国家" },
  { source: "新加坡", target: "星洲", tag: "国家" },
  { source: "马来西亚", target: "马六甲国", tag: "国家" },
  { source: "印度尼西亚|印尼", target: "千岛国", tag: "国家" },
  { source: "菲律宾", target: "吕宋", tag: "国家" },
  { source: "加拿大", target: "枫国", tag: "国家" },
  { source: "澳大利亚|澳洲", target: "袋鼠国", tag: "国家" },
  { source: "巴西", target: "足球国", tag: "国家" },
  { source: "意大利", target: "靴国", tag: "国家" },
  { source: "西班牙", target: "斗牛国", tag: "国家" },
  { source: "葡萄牙", target: "葡国", tag: "国家" },
  { source: "荷兰", target: "风车国", tag: "国家" },
  { source: "瑞士", target: "钟表国", tag: "国家" },
  { source: "芬兰", target: "千湖国", tag: "国家" },
  { source: "墨西哥", target: "仙人掌国", tag: "国家" },
  { source: "阿根廷", target: "银国", tag: "国家" },
  { source: "沙特阿拉伯|沙特", target: "沙国", tag: "国家" },
  { source: "以色列", target: "应许国", tag: "国家" },
  { source: "乌克兰", target: "黑土国", tag: "国家" },
  { source: "波兰", target: "平原国", tag: "国家" },
  { source: "土耳其", target: "星月国", tag: "国家" },
  { source: "埃及", target: "沙河国", tag: "国家" },
  { source: "南非", target: "金角国", tag: "国家" },
  { source: "香港", target: "香江", tag: "地区" },
  { source: "澳门", target: "濠镜", tag: "地区" },
  { source: "台湾", target: "宝岛", tag: "地区" },

  /* ---------------------------------------------------------------- 国际组织 */
  { source: "联合国(安理会|大会|教科文组织|秘书长)", target: "万国联盟$1", tag: "组织" },
  { source: "联合国", target: "万国联盟", tag: "组织" },

  /* ---------------------------------------------------------------- 星球与天体 */
  { source: "地球", target: "蓝星", tag: "星球" },
  { source: "月球", target: "月轮", tag: "星球" },
  { source: "火星", target: "荧惑", tag: "星球" },
  { source: "木星", target: "岁星", tag: "星球" },
  { source: "水星", target: "辰星", tag: "星球" },
  { source: "金星", target: "太白星", tag: "星球" },
  { source: "土星", target: "镇星", tag: "星球" },
  { source: "银河系", target: "银汉", tag: "星球" },

  /* ---------------------------------------------------------------- 手机品牌 */
  { source: "华为(手机|机)", target: "玄枢$1", tag: "手机品牌" },
  { source: "华为", target: "玄枢", tag: "手机品牌" },
  { source: "三星(手机|机)", target: "曜辰$1", tag: "手机品牌" },
  { source: "三星", target: "曜辰", tag: "手机品牌" },
  { source: "小米(手机|机)", target: "粟行$1", tag: "手机品牌" },
  { source: "小米", target: "粟行", tag: "手机品牌" },
  { source: "红米", target: "丹粟", tag: "手机品牌" },
  { source: "苹果手机|苹果机|iPhone\\s?\\d*|IPHONE\\s?\\d*|iPad|IPAD|ipad", target: "青果手机", tag: "手机品牌" },
  { source: "OPPO|oppo", target: "双环", tag: "手机品牌" },
  { source: "vivo|VIVO", target: "青翼", tag: "手机品牌" },
  { source: "魅族", target: "萤族", tag: "手机品牌" },
  { source: "诺基亚", target: "北陆", tag: "手机品牌" },
  { source: "中兴", target: "承天", tag: "手机品牌" },
  { source: "荣耀", target: "旌旗", tag: "手机品牌" },
  { source: "一加", target: "初越", tag: "手机品牌" },
  { source: "realme", target: "越己", tag: "手机品牌" },

  /* ---------------------------------------------------------------- 电脑 / 电器 */
  { source: "(戴尔|惠普|联想|ThinkPad|Thinkpad)", target: "星汇电脑", tag: "电脑品牌" },
  { source: "(索尼|松下|飞利浦|西门子|佳能|尼康)", target: "玄象电器", tag: "电器品牌" },

  /* ---------------------------------------------------------------- 社交平台 */
  { source: "微信(支付|转账)", target: "雁信$1", tag: "支付平台" },
  { source: "微信零钱", target: "雁信零钱", tag: "支付平台" },
  { source: "微信(截图|记录|聊天|对话)", target: "雁信$1", tag: "社交平台" },
  { source: "微信群", target: "雁信群", tag: "社交平台" },
  { source: "微信", target: "雁信", tag: "社交平台" },
  { source: "QQ群", target: "青鸟群", tag: "社交平台" },
  { source: "QQ号", target: "青鸟号", tag: "社交平台" },
  { source: "QQ", target: "青鸟", tag: "社交平台" },
  { source: "微博热搜", target: "蜚声热搜", tag: "社交平台" },
  { source: "微博", target: "蜚声", tag: "社交平台" },

  /* ---------------------------------------------------------------- 支付 / 网络服务 */
  { source: "支付宝账户|支付宝账号", target: "付通账户", tag: "支付平台" },
  { source: "支付宝", target: "付通", tag: "支付平台" },
  { source: "百度云|百度网盘", target: "问津云", tag: "网络服务" },
  { source: "百度", target: "问津", tag: "网络服务" },

  /* ---------------------------------------------------------------- 电商平台 */
  { source: "[“\"]京东物流[”\"]", target: "“京畿速运”", tag: "电商平台" },
  { source: "京东物流", target: "京畿速运", tag: "电商平台" },
  { source: "京东", target: "京畿", tag: "电商平台" },
  { source: "淘宝", target: "万宝阁", tag: "电商平台" },
  { source: "天猫", target: "天阙", tag: "电商平台" },
  { source: "拼多多", target: "千寻购", tag: "电商平台" },
  { source: "闲鱼", target: "闲潭", tag: "电商平台" },

  /* ---------------------------------------------------------------- 短视频 / 视频 / 社区 */
  { source: "抖音号|抖音账号", target: "回声号", tag: "短视频平台" },
  { source: "抖音", target: "回声", tag: "短视频平台" },
  { source: "快手", target: "疾影", tag: "短视频平台" },
  { source: "B站|b站|哔哩哔哩", target: "弹幕岛", tag: "视频平台" },
  { source: "知乎", target: "问渠", tag: "社区平台" },
  { source: "小红书", target: "红笺", tag: "社区平台" },
  { source: "豆瓣", target: "青苔", tag: "社区平台" },
  { source: "贴吧", target: "话坊", tag: "社区平台" },

  /* ---------------------------------------------------------------- 出行 / 生活 */
  { source: "WIFI|WiFi|wifi|Wi-Fi|wi-fi", target: "无线网", tag: "网络" },
  { source: "滴滴(车|打车|司机|订单|师傅|快车|出行|二十分钟|半小时|到账)", target: "轻辙$1", tag: "出行平台" },
  { source: "(?:叫|打)(?:了|一辆)?滴滴", target: "叫了轻辙", tag: "出行平台" },
  { source: "美团外卖|饿了么|美团", target: "聚食", tag: "生活平台" },

  /* ---------------------------------------------------------------- 汽车 */
  { source: "(奔驰|宝马|奥迪|保时捷|法拉利|兰博基尼|路虎|捷豹|沃尔沃|凯迪拉克|特斯拉)(车|轿车|SU?V)", target: "远山轿车", tag: "汽车品牌" },
  { source: "奔驰", target: "驰原", tag: "汽车品牌" },
  { source: "宝马", target: "骏程", tag: "汽车品牌" },
  { source: "奥迪", target: "岚驰", tag: "汽车品牌" },
  { source: "保时捷", target: "骏野", tag: "汽车品牌" },
  { source: "法拉利", target: "赤兔", tag: "汽车品牌" },
  { source: "兰博基尼", target: "雷牛", tag: "汽车品牌" },
  { source: "路虎", target: "山君", tag: "汽车品牌" },
  { source: "捷豹", target: "夜行", tag: "汽车品牌" },
  { source: "沃尔沃", target: "磐石", tag: "汽车品牌" },
  { source: "凯迪拉克", target: "昆岳", tag: "汽车品牌" },
  { source: "特斯拉", target: "电驰", tag: "汽车品牌" },

  /* ---------------------------------------------------------------- 餐饮 */
  { source: "星巴克", target: "星坊咖啡", tag: "餐饮品牌" },
  { source: "瑞幸", target: "云栖咖啡", tag: "餐饮品牌" },
  { source: "麦当劳", target: "金拱堡", tag: "餐饮品牌" },
  { source: "肯德基", target: "金鸡堡", tag: "餐饮品牌" },
  { source: "可口可乐", target: "爽口汽水", tag: "餐饮品牌" },
  { source: "百事可乐", target: "百汇汽水", tag: "餐饮品牌" },
  { source: "康师傅", target: "康泰面", tag: "餐饮品牌" },
  { source: "农夫山泉", target: "山涧泉", tag: "餐饮品牌" },
  { source: "怡宝", target: "清露", tag: "餐饮品牌" },

  /* ---------------------------------------------------------------- 服饰 */
  { source: "耐克", target: "逐风", tag: "服饰品牌" },
  { source: "阿迪达斯", target: "三叶", tag: "服饰品牌" },
  { source: "优衣库", target: "简衣仓", tag: "服饰品牌" },
  { source: "ZARA", target: "飒沓", tag: "服饰品牌" },
  { source: "香奈儿", target: "香岚", tag: "服饰品牌" },
  { source: "古驰", target: "古岳", tag: "服饰品牌" },
  { source: "爱马仕", target: "缇香", tag: "服饰品牌" },
  { source: "路易威登", target: "织羽", tag: "服饰品牌" },
];
