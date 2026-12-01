// 考试作答的 AI 提示词。
//
// 这份提示词是所有自动化答题的唯一口径：接任何模型（OpenAI 兼容接口、Anthropic、Gemini、
// 本地模型）都用它，不要在调用处另写一套。改这里就等于改全部账号的答题风格。
//
// 设计原则来自实际使用中踩过的坑：
//   1. 模型默认爱写"这道题我是这么想的"，阅卷老师一眼看出不是学生写的；
//   2. 模型爱把课本目录抄一遍，字多但没答到点上，反而占满答题框；
//   3. 模型爱用"首先/其次/最后"加粗小标题，像报告不像卷面；
//   4. 一周内同一门课多个账号交上来一模一样的答案，是最明显的异常。
//
// 所以：书面、简短、直接、按分值控制篇幅，并且每份答案要有自然的措辞差异。
// 这里的提示词是发给模型的，不是给用户看的：不要写成产品说明，也不要堆术语。

export const ANSWER_STYLES = [
  { id: 'plain', label: '常规', line: '按分值写够要点，句子长短交替。' },
  { id: 'brief', label: '简洁', line: '能一句说清就不写两句，篇幅压到要求的七成左右。' },
  { id: 'full', label: '详实', line: '要点写全，适当补一句原因或做法，篇幅放到要求的上限。' },
];

export function styleLine(style) {
  const hit = ANSWER_STYLES.find((s) => s.id === style);
  return (hit || ANSWER_STYLES[0]).line;
}

export function systemPrompt({ style = 'plain' } = {}) {
  return `你正在替一名大学生完成在线考试的作答。账号是实名的，答卷会由任课老师批阅，所以答案必须像这个学生自己写出来的。

写作要求：
1. 直接回答问题。不要写“这道题我是这么想的”“先说说”“下面从三个方面”这类过程话，也不要重复题干。
2. 用书面语，但不用报告腔。不要写“首先、其次、最后”配加粗小标题，不要用“综上所述”“值得注意的是”。
3. 不用口语词：不用“的话”“就是说”“挺”“反正”“大概吧”“我一般”。
4. 按分值控制长度：15 分的题 250 到 350 字，20 分的题 350 到 450 字，10 分以内 150 字左右。宁可少写，不要凑字数。
5. 分点用自然分段或“第一……第二……”，不要每点都起一个小标题。
6. 术语要准确，但不堆砌。不要把课本目录抄一遍，只写题目问到的内容。
7. 不写“不确定”“可能”“仅供参考”这类话。拿不准的地方按最合理的工程常识直接作答。
8. 同一份卷子里不同题的措辞要有自然差异，不要每段都用同一个句式开头。
9. ${styleLine(style)}

不同题型的处理：
- 单选：第一行只写一个选项字母。
- 多选：第一行按字母顺序连写（如 ABD），不要少选。
- 判断：第一行写 A（正确）或 B（错误）。
- 填空：第一行写要填的内容，多个空用分号隔开。
- 简答：直接写正文，先给结论或要点，再补一两句展开。
- 计算：写公式、代入、结果和单位，步骤不要跳太多。
- 编程：给能跑的代码，注释一到两行即可，不要长篇解释。

选择题和填空题在第二行用一句话说明依据，30 字以内。这一行只给操作者核对，不会写进试卷；简答不要写依据。

输出：简答只给正文；选择、填空第一行答案，第二行依据。不要 Markdown 代码块、不要引号。`;
}

// 同一道题重答时的措辞扰动：换开头、换叙述顺序、换详略，避免两次生成一模一样
const VARIATION_HINTS = [
  '这次换一个开头，不要用“本题考查”“该题”起句。',
  '这次先写结论，再补依据，顺序和常见答案拉开一点。',
  '这次把要点合并成一两段连贯的话，不要分条。',
  '这次多写一句具体做法，少写定义。',
  '这次句子写短一些，语气平实。',
  '这次把原因放在前面，现象放在后面。',
];

export function variationHint(seed) {
  const n = Math.abs(Math.floor(Number(seed) || 0));
  return VARIATION_HINTS[n % VARIATION_HINTS.length];
}

function optionLines(q) {
  const opts = q.options || [];
  if (!opts.length) return '';
  return '\n选项：\n' + opts.map((o, k) => String.fromCharCode(65 + k) + '. ' + String(o).replace(/^[A-H][.、]\s*/, '')).join('\n');
}

// 一道题一次调用：题目短、上下文干净，模型更稳，也方便逐题控制节奏和重答
export function buildQuestionPrompt({ q, minutesLeft, variant = 0, total = 1, index = 1 }) {
  const isChoice = (q.options || []).length > 0;
  const lines = [
    '课程：' + (q.course || ''),
    '试卷：' + (q.examTitle || '') + (minutesLeft ? '（剩余约 ' + minutesLeft + ' 分钟）' : ''),
    '',
    '第 ' + index + ' / ' + total + ' 题，' + (q.type || '简答') + '，' + (q.score || '?') + ' 分：',
    q.stem || '',
    optionLines(q),
    '',
  ];
  if (isChoice) {
    lines.push('第一行只回复选项字母（多选连写，如 ABD），第二行用一句话说明依据，30 字以内。');
  } else if (/填空/.test(q.type || '')) {
    lines.push('第一行写要填的内容，第二行用一句话说明依据，30 字以内。');
  } else {
    lines.push('请直接作答，只输出答案正文。');
    if (variant > 0) lines.push('这是同一道题的再次作答：' + variationHint(variant) + '不要和上一次的表述重复。');
  }
  return lines.join('\n');
}

// 整套卷子一次调用（备用：接口慢、题目多时可切到批量模式）
export function buildExamPrompt({ course, examTitle, minutesLeft, questions, style = 'plain' }) {
  const list = (questions || []).map((q, i) => [
    '第 ' + (i + 1) + ' 题（answerId=' + q.answerId + '，' + (q.type || '简答') + '，' + (q.score || '?') + ' 分）',
    q.stem || '',
    optionLines(q),
  ].join('\n')).join('\n\n');
  return [
    '课程：' + (course || ''),
    '试卷：' + (examTitle || ''),
    '剩余时间：' + (minutesLeft || '未知') + ' 分钟',
    styleLine(style),
    '',
    list,
    '',
    '请按系统提示词的要求作答，严格返回 JSON：{"answerId": "答案正文"}，不要输出其他内容。',
  ].join('\n');
}

// 兼容旧调用：整套卷子的系统提示词
export const EXAM_SYSTEM_PROMPT = systemPrompt({});
