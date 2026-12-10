const fs = require("node:fs"); // 读取随应用一起部署的本地知识文档，避免运行时依赖外部向量服务。
const path = require("node:path"); // 使用绝对路径定位知识库，保证从任意工作目录启动结果一致。

const STOP_WORDS = ["什么", "为什么", "为何", "怎么", "怎样", "如何", "必须", "需要", "一下", "请问", "告诉我", "相关", "规定"]; // 过滤任务句式词，降低通用词对检索得分的干扰。

function normalize(value) { // 统一检索文本的大小写和空白字符。
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim(); // 空值按空字符串处理，不抛出异常。
} // 结束文本归一化函数。

function queryTerms(query) { // 从中文任务中提取关键词和二元词元用于可解释的词法检索。
  const cleaned = STOP_WORDS.reduce((text, word) => text.replaceAll(word, " "), normalize(query)); // 先移除不承载业务含义的提问词。
  const latin = cleaned.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/g) || []; // 保留 GPS、TMS、f44 等英文与证据标识。
  const terms = new Set(latin); // 使用集合避免重复词元重复计分。
  for (const segment of cleaned.match(/[\u4e00-\u9fff]+/g) || []) { // 中文没有空格分词，按连续片段生成词元。
    if (segment.length <= 4) terms.add(segment); // 短业务词直接作为一个完整词元。
    for (let index = 0; index < segment.length - 1; index += 1) terms.add(segment.slice(index, index + 2)); // 二元词元可命中“弱网”“接管”等中文业务短语。
  } // 结束中文片段处理。
  return [...terms].filter((term) => term.length > 1); // 去除单字噪声后返回稳定词元列表。
} // 结束查询词元提取函数。

class KnowledgeBase { // 封装本地知识加载、检索统计和引用生成。
  constructor(filePath = path.join(__dirname, "..", "knowledge", "documents.json")) { // 默认读取项目内可追溯知识文档。
    this.filePath = filePath; // 保存路径便于测试诊断和部署核查。
    const documents = JSON.parse(fs.readFileSync(filePath, "utf8")); // 启动时同步加载小规模知识库，失败应阻止服务假装可用。
    this.documents = documents.map((document) => ({ ...document, searchable: normalize([document.title, document.content, ...(document.keywords || []), ...(document.evidence || [])].join(" ")) })); // 预先构建只读检索字段。
  } // 结束知识库构造函数。

  search(query, limit = 3) { // 按关键词覆盖度返回最相关知识片段及原始证据编号。
    const normalizedQuery = normalize(query); // 保存归一化查询用于短语和关键词命中。
    const terms = queryTerms(query); // 生成可解释的词法检索词元。
    if (!normalizedQuery || !terms.length) return []; // 空查询不返回任意文档，避免无依据回答。
    const ranked = this.documents.map((document) => { // 为每篇知识文档计算透明分数。
      let score = 0; // 初始化当前文档得分。
      for (const keyword of document.keywords || []) { // 优先使用人工整理的业务关键词。
        if (normalizedQuery.includes(normalize(keyword))) score += Math.max(4, normalize(keyword).length * 2); // 完整关键词命中比通用二元词元权重更高。
      } // 结束关键词计分。
      for (const term of terms) { // 计算查询词元在标题、正文和证据中的覆盖情况。
        if (document.searchable.includes(term)) score += term.length > 2 ? 2 : 1; // 长词元包含更多业务信息，给予稍高权重。
      } // 结束词元计分。
      const matchedTerms = terms.filter((term) => document.searchable.includes(term)); // 返回实际命中词元，便于测试和界面解释检索过程。
      return { id: document.id, title: document.title, content: document.content, source: document.source, evidence: document.evidence, score, matched_terms: matchedTerms.slice(0, 12) }; // 不暴露内部预处理字段。
    }).filter((document) => document.score > 0).sort((left, right) => right.score - left.score || left.id.localeCompare(right.id)); // 先按相关性排序再确定动态阈值。
    if (!ranked.length) return []; // 没有任何命中时保持空结果并由上层明确拒答。
    const threshold = Math.max(2, ranked[0].score * 0.2); // 过滤仅有通用词碰撞的低分文档，减少无关知识进入模型上下文。
    return ranked.filter((document) => document.score >= threshold).slice(0, Math.max(1, Math.min(limit, 5))); // 返回达到相对相关阈值的前 N 条并限制上下文长度。
  } // 结束知识检索方法。

  stats() { // 返回可公开展示的知识库覆盖信息。
    return { documents: this.documents.length, sources: [...new Set(this.documents.map((document) => document.source))].length, method: "关键词与中文二元词元检索", ids: this.documents.map((document) => document.id) }; // 统计只包含合成知识，不泄露业务记录。
  } // 结束知识库统计方法。
} // 结束知识库类定义。

module.exports = { KnowledgeBase, queryTerms }; // 导出知识库和词元函数供智能体与自动化测试复用。
