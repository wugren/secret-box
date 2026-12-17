# 桌面 Chrome 如何提示已保存账号、保存或更新密码

本文以 **Chrome / Chromium 158.0.8127.36** 为基准，讨论桌面浏览器里的 HTML 用户名与密码。下文的链接均固定到这个版本。浏览器会在两个时刻解析同一张表单：展示已存账号前，要判断哪些字段可以填；用户输入或提交后，要判断实际输入的哪一个值可以保存。同一个 `new-password` 字段在这两次解析中可以得到不同待遇。[填充时重新解析](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1191-L1252) · [保存时重新解析](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1057-L1130)

要逐事件复现并核对 Chrome 的决策，可直接使用[固定输入、状态表与对照命令](#chrome-parity)。

| 要追踪的现象 | 从哪里开始读 | 哪一步决定用户能看到什么 |
| --- | --- | --- |
| 点击或输入时，已保存账号是否出现 | 渲染器发现字段 → 浏览器解析角色、查询凭据 → 当前字段发起候选请求 | 候选经过筛选才进入下拉列表；页面载入时自动填值、预览、用户选中后填值各有自己的条件 |
| 提交后，是否弹出保存或更新气泡 | 输入时暂存候选 → 原生提交、页面导航或动态提交信号 → 浏览器判断本次尝试的结果 | 密码管理器比较已存凭据并决定是否询问，桌面 UI 再决定是否自动弹出气泡 |

## 一、用户操作输入框时，Chrome 怎样提供已保存的账号

### 1. 发现表单，并确定字段属于哪个页面

每个可用的 frame 都有自己的 `PasswordAutofillAgent`。它在文档解析、页面加载完成以及动态表单出现时收集字段。`PasswordFormsParsed` 让浏览器开始准备表单管理器和凭据；`PasswordFormsRendered` 报告当前可见表单，也供提交后的结果判断使用。后一路径检查表单是否至少有一个可聚焦控件。没有 `<form>` 的输入也有专门的提取路径，可以按同一文档中未归属表单的控件生成 `FormData`。[表单提取与两类通知](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1375-L1582) · [浏览器接收两类报告](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/content/browser/content_password_manager_driver.cc#L508-L553)

初筛的成本很低。`IsRendererRecognizedCredentialForm` 接受含密码输入框、含 `username` 或 `webauthn` 自动完成提示，或 `name` / `id` 看起来像密码的表单。初筛通过只表示值得交给密码管理器。浏览器还要从快照中找出用户名、当前密码、新密码和确认密码；某些字段最后会被排除。[渲染器的初筛条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/common/password_manager_util.cc#L63-L79) · [字段解析入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1361-L1447)

**案例：弹层与动态控件。** 页面加载时只有一个“登录”按钮，点击后才插入表单。`OnDynamicFormsSeen` 会重新收集表单。即使有多个结构相似的输入，Chrome 后续也能用当前 frame 中的 `FormRendererId`、`FieldRendererId` 查找对应表单和控件。Shadow DOM 中的原生输入还有专门的表单归属与宿主遍历逻辑；仅用绘图或普通 `div` 模拟的控件不能从这些代码推导出相同支持。[动态扫描](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1375-L1383) · [Shadow DOM 的字段归属](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_autofill_util.cc#L2380-L2411) · [动态表单的浏览器测试](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L523-L558)

### 2. 为字段分配角色

`FormDataParser::ParseAndReturnParsingResult` 先收集文本类字段。保存模式优先采用已记录的 `user_input`，缺少它时读取字段当前值，并过滤空值和看起来已被网站遮盖的值。填充模式允许字段为空，否则用户刚打开的登录页往往连候选请求都无法建立。[取值顺序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L194-L202) · [按模式处理字段](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1115-L1163)

角色识别分层进行。有可用的模型预测时先尝试模型；仍有空缺时使用服务端字段预测；已有完整结果时仍可应用专门的服务端覆盖规则。随后按需要处理 `autocomplete` 并用本地启发式补全。特定阶段发现角色冲突会重置相应解析状态。服务端明确判定与凭据无关的字段可列入禁止展示密码建议的集合。缺少预测数据的页面仍可走 HTML 标记与本地规则。[预测、冲突和排除](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1385-L1451) · [自动完成标记和启发式](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1457-L1529)

| 网页结构 | 该版本如何解释 |
| --- | --- |
| `autocomplete="username"`、`current-password` 或 `new-password` | 解析器读取字段用途标记。第一个符合条件的 `new-password` 可成为新密码，第二个可成为确认栏；保存时两个标记栏的值不同，会放弃该组标记给出的新密码结论。[自动完成标记解析](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L623-L692) |
| 一组缺少可靠标记的文本框和密码框 | 基础启发式在第一个相关密码框之前反向寻找用户名，考虑可交互性和输入值等信号。已有用户名及 HTML 上下文预测也可能影响结果。[查找用户名](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L808-L873) · [利用页面上下文](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1473-L1505) |
| 一个、两个或三个未标明用途的密码框 | 在基础启发式中，一个候选通常按当前密码处理；两个非空且相同的值可推断为新密码和确认密码，两个不同值可按旧密码和新密码解释。三个候选还要比较各自的值。更强的字段预测或明确标记可能先确定角色。[多个密码栏的判定分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L266-L332) |
| 验证码、银行卡字段、只读字段或被拆成单字符的 PIN | `one-time-code` 和非凭据预测参与筛选。只读字段的处理还取决于交互记录；特定弱判断会落入 `only_for_fallback`。保存时若选中的密码过短，还可能只保留手动入口。[候选筛选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L714-L798) · [短密码分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1552-L1578) · [验证码上游测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L1092-L1124) |

**复现解析器时的执行顺序。** 表单字段总数大于 10,000、URL 无效或预处理后没有字段，会直接返回空的解析结果。进入分层识别后，`ShouldContinueParsing` 的实际条件是“模型解析未完成且尚未认定为单用户名表单”。服务端预测、`autocomplete` 和本地规则在各自入口都要按当前状态判断；完整模型结果仍要检查显式服务端覆盖。同一字段被不同角色占用时会在指定阶段重置，最后还要调用 `Sanitize`。[数量上限](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.h#L160-L164) · [继续解析的谓词](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1242-L1252) · [阶段与冲突处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1361-L1478)

**没有强预测时，多个密码框的精确分配。** 当基础启发式还没有当前或新密码栏时，先按可交互程度选取密码控件，保存模式再排除有效输入值为空的字段。若进一步排除疑似非密码字段、只读等字段后列表为空，恢复前一步的备选列表并标记 `is_fallback`。下面的 P1、P2、P3 是该列表中的顺序，比较的是各字段此时的 `value()`；组装保存值时另调用优先取 `user_input` 的 `GetFieldValue`。[候选筛选与恢复](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L721-L799) · [何时进入此表](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L888-L916) · [值的两处用法](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L196-L202) · [角色分配原函数](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L268-L328)

| 候选个数 | 按顺序命中的第一个条件 | 当前密码 | 新密码 | 确认密码 |
| --- | --- | --- | --- | --- |
| 1 | 任意 | P1 | — | — |
| 2 | P1 非空且 P1 = P2 | — | P1 | P2 |
| 2 | 其余，包括填充模式下两栏都空 | P1 | P2 | — |
| ≥ 3 | P1 非空且 P1 = P2 = P3 | P1 | — | — |
| ≥ 3 | P2 = P3，包括三栏都空 | P1 | P2 | P3 |
| ≥ 3 | P1 = P2 | — | P1 | P2 |
| ≥ 3 | 其余，包括只有 P1 = P3 | P1 | — | — |

表中 ≥ 3 的角色分配只比较前三项。后处理同样影响结果：填充模式命中 WebAuthn 时，如有新密码却无当前密码，先把该栏移为当前密码，再清掉新密码及确认角色；保存模式选中的新密码（无新密码时取当前密码）长度至多 **1 个 UTF-16 码元**时标记为仅手动回退。构造结果时，密码角色、单用户名、接受 WebAuthn 三项都没有才返回空表单指针。[WebAuthn 与只允许手动回退](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1518-L1578) · [长度比较](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1233-L1235) · [组装返回值](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1191-L1217)

### 3. 查询凭据，决定是否在加载时自动填值

浏览器以表单 URL 生成 HTML 凭据的 `signon_realm`。因此页面内的跨域登录 frame 有自己的凭据来源。`FormFetcherImpl` 查询可用的密码存储，`FindBestMatches` 综合匹配类型、最近使用时间和存储位置排序。相同用户名和密码在两个存储中出现时可合并来源；同名、不同密码且来自不同存储的记录可以同时留下。查询结果包含首选项，也可包含其他账号。[凭据来源](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1194-L1217) · [存储查询](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_fetcher_impl.cc#L89-L149) · [匹配排序与合并](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_util.cc#L319-L362)

`PasswordFormManager::Fill` 在需要时短暂等待预测再调用 `FillNow`。如果凭据仍在查询、当前 driver 已失效或填充次数已用完，当前调用会返回。拿到匹配后，桌面 Chrome 还会计算 `wait_for_username`：无痕模式、启用填充前生物验证、部分关联站点匹配或公共后缀匹配、跨源祖先 frame、没有可填的当前密码栏、密码已有值等情形，都可能要求等待交互。渲染器先保存“选择账号后可用”的字段映射，再决定是否执行加载时自动填充。**看到字段为空，仍可能在点开时看到已保存账号。** [异步填充入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1191-L1252) · [等待交互的条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_filling.cc#L211-L281) · [保存映射与自动填充的先后顺序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1655-L1680)

### 4. 响应点击、编辑、方向键和自动聚焦

| 触发 | Chrome 的处理 |
| --- | --- |
| 点击文本输入框 | 在焦点处理完成后，识别到当前控件是刚点击的对象，会以 `kFormControlElementClicked` 请求候选。普通焦点移动与点击各有分支，单次 `focus` 不能保证打开密码下拉框。[焦点处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L2294-L2342) |
| 手动编辑用户名 | 先更新密码状态，再生成本次编辑的候选请求。需要筛选时传入当前文本作前缀；浏览器端把用户名和前缀转为小写，再做前缀匹配。某些触发方式要求完整列表，功能开关也可关闭过滤。[文本变更](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L968-L1004) · [生成筛选条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1867-L1893) · [前缀匹配实现](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L124-L148) |
| 在密码栏请求候选 | 从该字段的映射找表单；部分情况下可回退到已提供的填充数据，并寻找其前面的用户名栏。构造请求时用户名筛选串为空。若已在同表单的另一个密码栏接受了建议，特定分支会抑制重复展示。[字段映射与回退](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1225-L1294) · [密码栏候选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1886-L1893) |
| 在文本框按 ↑ 或 ↓ | `DidReceiveKeyDown` 以键盘触发来源重新请求；展示前仍检查该字段能否编辑、当前值和光标位置等条件。[键盘入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L1057-L1080) · [公共展示条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L1687-L1737) |
| 网页设置 `autofocus` | 在等待交互的填充路径上，首次收到该表单的填充数据时，如果目标字段已经聚焦且 `kShowSuggestionsOnAutofocus` 开启，可补发一次建议请求。字段聚焦与凭据查询完成的先后顺序在这里很重要。[首次数据到达后的判断](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L2407-L2441) |

`CreateRequestForDomain` 检查输入框类型、可编辑性、可填写的目标、文本长度和 frame 有效性。`AutofillAgent::ShowSuggestions` 还检查禁用、只读、已有预览值，以及当前触发方式是否允许空值、是否要求光标位于末尾。需要生成密码时，密码生成 UI 在某些路径上优先。这解释了为什么同一个字段点击时有候选，在文本中间继续输入时却可能收起面板。[密码候选请求的前置条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1832-L1893) · [公共展示及生成密码的优先级](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L1687-L1757)

**案例：输入前缀和从密码栏打开同一组账号。** 假设当前来源已保存 `Alice`、`albert` 和 `bob`。在启用前缀筛选的编辑路径中，输入 `AL` 后前两个账号符合条件；输入 `li` 时，`Alice` 也会被过滤，因为匹配从头开始。从密码栏发起普通候选请求时传入空筛选串，这三个账号都能通过用户名过滤。最终列表还受其他展示条件影响。[生成请求](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1867-L1893) · [候选逐项过滤](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L124-L148)

**手动选择入口。** 如果用户主动调用密码管理器的手动填充，渲染器可为没有自动识别到已存密码的字段发起 `kManualFallbackPasswords` 请求，前提包括有效文档和可使用密码管理器的 frame。桌面浏览器走独立流程，分别构造推荐项和可供用户选择的其他已存凭据。这个列表能显示一个账号，并不代表初次点击输入框的普通候选也应包含它。[手动请求](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1896-L1922) · [桌面手动填充入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_autofill_manager.cc#L1067-L1099) · [手动列表构造](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L624-L695)

### 5. 预览、接受候选、实际填值

浏览器端 `PasswordSuggestionGenerator` 用已有凭据构造条目；`PasswordAutofillManager` 分别处理选中预览和接受建议。接受密码条目后，按平台与设置处理身份验证，再让 driver 向原 frame 下发填充指令。渲染器按当前字段身份与可编辑状态写值。加载时的自动填充还有 `PasswordValueGatekeeper`，可先设置建议值，等用户手势后再把值交付给控件。[构造密码候选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L467-L550) · [预览和接受](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_autofill_manager.cc#L303-L372) · [实际填充与本机身份验证](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_autofill_manager.cc#L840-L889) · [用户手势与实际值](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L746-L784)

**案例：先手动输入用户名，再从密码栏选一个账号。** 已有用户名在什么条件下可被覆盖，由下面这段 Chromium 原码决定。形参是 Blink 的 `WebInputElement`；结果会被 `FillUsernameAndPasswordElements` 与“选中账号的用户名是否为空”等条件共同使用。焦点在密码栏时，手动输入的非空用户名通常会保留；可编辑的密码栏可以单独填入所选密码。[判定原文](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L163-L168) · [调用位置](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L916-L944)

```cpp
bool IsUsernameAmendable(const WebInputElement& username_element,
                         bool is_password_field_selected) {
  return username_element && IsElementEditable(username_element) &&
         (!is_password_field_selected || username_element.IsAutofilled() ||
          username_element.IsPreviewed() || username_element.Value().IsEmpty());
}
```

## 二、用户输入并提交后，Chrome 怎样决定提示保存或更新

### 1. 输入阶段已经可以有待保存候选

文本编辑会经过 `UpdatePasswordStateForTextChange`。如果渲染器识别出凭据表单，或浏览器已为该字段提供填充数据，渲染器把当前表单快照报告给浏览器。`OnInformAboutUserInput` 可以调用 `ProvisionallySaveForm`；这一调用使用手动回退路径，要求匹配查询已完成。普通原生提交也能以最新表单数据再次调用暂存。暂存把数据放入当前表单管理器，供后续结果判断和可能的手动入口使用。[输入通知](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L851-L859) · [哪些输入会发送快照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1956-L1979) · [浏览器暂存入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1025-L1055) · [两条暂存路径的条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1207-L1260)

`PasswordFormManager::ProvisionallySave` 用 `kSaving` 重新解析提交快照，检查解析结果是否有非空密码。另有一项 OTP 检查，针对解析为当前密码的字段 ID（`password_element_renderer_id`）询问该栏是否被填入一次性验证码；命中时放弃暂存。解析失败或没有可用密码时会清理这次提交状态。对变更密码或注册表单，保存值的选择在下游单独完成。下面是选择函数的原码，返回值还带有字段 ID 和字段名称，便于保留所选值的来源。[暂存校验](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1057-L1129) · [密码选择函数](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_save_manager_impl.cc#L48-L58)

```cpp
AlternativeElement PasswordToSave(const PasswordForm& form) {
  if (form.new_password_value.empty()) {
    DCHECK(!form.password_value.empty() || form.IsFederatedCredential());
    return {AlternativeElement::Value(form.password_value.value()),
            form.password_element_renderer_id,
            AlternativeElement::Name(form.password_element)};
  }
  return {AlternativeElement::Value(form.new_password_value.value()),
          form.new_password_element_renderer_id,
          AlternativeElement::Name(form.new_password_element)};
}
```

**案例：登录密码被标成 `autocomplete="new-password"`。** 即使没有 `current-password`，非空的新密码值仍能成为保存候选。上游 `FormSubmitWithOnlyNewPasswordField` 验证了完整后半段：提交、用空的 parsed 和 rendered 列表模拟导航后原表单消失、请求保存，模拟用户确认，然后检查存储中该值成为当前密码。该测试能说明为什么这种标记既可能阻止加载时预填旧密码，又能支持提交后保存。[上游保存测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L930-L972) · [加载时等待交互的条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_filling.cc#L242-L255)

**案例：第一页填邮箱，第二页只填密码。** 浏览器记录近期修改的可能用户名，保留 driver、字段 ID、来源、时间、`autocomplete` 和 OTP 提示。提交密码时，从另一表单的候选中按来源匹配、时效、预测和字段证据挑选；空值、过期值、无单用户名预测支持的疑似 OTP 会被排除。已有同表单用户名时，还要比较哪一项证据更可靠。通过候选筛选与最终展示在保存气泡中是两个判断。[记录候选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L998-L1025) · [筛选与优先级](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1551-L1608) · [决定采用表单外用户名](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1706-L1779) · [分步登录与验证码测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L5577-L5644)

**案例：用户粘贴密码，网页脚本随后又重写输入值。** `TextFieldValueChanged` 先记录字段值和用户输入标志，随后检查焦点；配置要求用户手势时，正在粘贴也是允许条件。脚本赋值走 `JavaScriptSetValue`。对可访问且确实发生变化的字段，`OnJavaScriptChangedValue` 可以刷新已跟踪表单中的那个字段，但脚本给另一张表单赋值不会据此把跟踪对象切过去。这解释了 Chrome 为什么同时记录字段当前值和用户输入历史。[编辑及粘贴入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L922-L948) · [脚本赋值入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L2360-L2386) · [更新已跟踪快照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L230-L254)

### 2. 识别提交信号

Chrome 在渲染器里跟踪最近交互过的表单，或者未归属表单的字段。以下是 `FormSubmissionTracker` 与密码组件之间的主要路径。不同来源携带的证据不同；`PROBABLY_FORM_SUBMITTED` 在此版本的 `PasswordAutofillAgent::FireHostSubmitEvent` 中直接返回。若要解释一次主页面重载后的提示，还要看下一节的浏览器导航路径。[跟踪与分发](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L424-L480) · [密码组件对各类事件的处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L2097-L2124)

| 站点行为 | 浏览器观察及后续处理 |
| --- | --- |
| 原生表单提交 | 提交回调取得当前表单快照；`FORM_SUBMISSION` 转给 `OnFormSubmitted` 并送往浏览器暂存。提交后仍需判定结果。[原生回调](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L383-L423) · [密码组件发送表单](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L2097-L2156) |
| JavaScript 使用 XHR 或 `fetch()` 登录 | 窗口 frame 中请求完成且 HTTP 状态符合成功条件时，Blink 的两套实现都能触发 `AjaxSucceeded`。跟踪器检查之前交互过的表单是否已移除、其控件是否已全部不可聚焦，或未归属表单的对应字段是否消失或不可聚焦。若表单仍在，可继续观察其消失。单个 HTTP 成功响应不等于业务认证成功。[XHR 完成回调](https://github.com/chromium/chromium/blob/158.0.8127.36/third_party/blink/renderer/core/xmlhttprequest/xml_http_request.cc#L1778-L1786) · [Fetch 完成回调](https://github.com/chromium/chromium/blob/158.0.8127.36/third_party/blink/renderer/core/fetch/fetch_manager.cc#L861-L876) · [表单消失的定义](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L481-L509) |
| SPA 在当前文档内导航 | `DidFinishSameDocumentNavigation` 记录导航，再检查被跟踪的表单是否消失或不能聚焦。根据启用的观察机制，先消失后收到信号、先收到信号后消失，都有相应处理。[同文档导航](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L314-L319) · [元素消失时检查此前事件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L136-L174) |
| 原登录 iframe 被从 DOM 删除 | 非最外层 frame 因 `kFrameDeletion` 分离时可产生 `FRAME_DETACHED`；普通 frame 导航导致渲染器被替换有独立处理。动态信号还需有被跟踪的表单和浏览器端可用的提交候选。[frame 删除条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L367-L380) · [动态事件与提交来源的核对](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L881-L930) |
| 自动填充后页面移除相关控件 | 跟踪器有 `DOM_MUTATION_AFTER_AUTOFILL` 路径。满足自动填充和跟踪条件的消失事件可以参与推断；普通的 DOM 更新并不具有同样含义。[自动填充后的消失处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L136-L174) · [分发条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L424-L463) |
| 修改密码后网页清空表单 | 对已判定为改密或重置的提交，浏览器可用相关新密码栏被清空作为成功信号。普通登录或注册表单中密码栏被清空时走可能失败的判断。[密码表单清空分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L932-L978) |

以下是 `AjaxSucceeded` 的 Chromium 原码。其作用是记录请求成功，并让跟踪器检查表单状态。若要理解触发时机，要一起读 `CanInferFormSubmitted` 和 `ElementDisappeared`。[函数原文](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L130-L134) · [表单可聚焦性检查](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L493-L509)

```cpp
void FormSubmissionTracker::AjaxSucceeded() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(form_submission_tracker_sequence_checker_);
  submission_triggering_events_.xhr_succeeded = true;
  FireSubmissionIfFormDisappear(SubmissionSource::XHR_SUCCEEDED);
}
```

### 3. 导航之后怎样推断登录结果

**完整文档导航。** 主页面提交新文档时，浏览器检查发起方、导航类型和点击来源。`DidNavigateMainFrame(form_may_be_submitted)` 可把旧页面的已提交表单管理器移出缓存，以便导航结束后继续处理。新页面上报可见表单时，`OnPasswordFormsRendered` 会检查保存候选是否可用、最后一次导航是否为 HTTP 错误，以及报告来自主 frame 还是源表单所在 frame。[浏览器导航入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/content/browser/content_password_manager_driver_factory.cc#L95-L108) · [跨导航保留候选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L761-L808) · [渲染后的结果判断](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1533-L1626)

新页面又出现与原提交相似的登录表单时，有三种结局。仍是原表单且关键字段 ID 相同，可以继续等待；某些改密或重置表单清空后，可以继续判成功；其余相似表单重新出现时走登录失败分支。如果通过检查且没有这样的失败证据，则进入 `OnLoginSuccessful`。此处的“成功”是密码管理器的推断，源码没有要求网站提供统一的“账号已登录”元素。[字段身份检查](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L205-L233) · [表单重现与成功出口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1588-L1626)

**同文档的动态结果。** `OnDynamicFormSubmission` 要求存在已提交的候选，并核对报告的 frame。主 frame 或原表单 frame 可以参与；其他子 frame 的无关事件会被排除。随后还要通过 `IsAutomaticSavePromptAvailable`，其中包括凭据匹配已完成、记录不是仅支持手动回退等条件。Google 账号的 GAIA 域有一个明确的例外，此路径会等待完整导航。[动态提交处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L881-L930) · [自动提示资格](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1489-L1525)

**案例：带空格的“登 录”链接，跨域 iframe 内只有一个新密码栏。** 先前在隔离配置的桌面 Chrome 158 上，用虚构域名、虚构凭据及下列结构观察了 Chrome 的 `chrome://password-manager-internals/`。示例只展示输入结构；后续动作为对照实验各自设置的脚本行为。

```html
<form>
  <input name="email" type="text" autocomplete="off">
  <input type="password" style="display:none">
  <input name="password" type="password" autocomplete="new-password">
  <a href="javascript:void(0)">登&nbsp;&nbsp;录</a>
</form>
```

| 输入相同凭据后，各自执行的动作 | 本机观察 |
| --- | --- |
| 请求成功，原表单继续显示 | 观察期间未记录自动显示保存气泡。 |
| XHR 成功后移除当前文档中的原表单 | 记录 `XHR_SUCCEEDED`，随后记录 `Show password prompt`。 |
| 父页面重载同一 URL，新文档没有登录表单 | 有无事先发出 XHR 的两组均记录 `OnPasswordFormsRendered` 和 `Show password prompt`；该次成功指示事件记为 `NONE`。这条路径与渲染后检查吻合。 |
| 仅移除 iframe，父页面保持原样 | 在这次对照中没有记录自动显示气泡。源码允许处理特定 frame 删除；这次观察不能推出每次删除都会提示。 |

这里记录的是触发保存 UI 的浏览器决策。实验没有向真实账号服务认证，也没有验证某个生产站点具体走哪条分支。上游另有对照测试覆盖 XHR、Fetch、未填写的表单，以及子 frame 提交后主页面加载的情况。[XHR 正反例](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L739-L846) · [Fetch 正反例](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L871-L979) · [子 frame 提交与主页面加载](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L6038-L6105)

**回到 `id.163.com/mail/index.html#/email`。** 上述字段解析、XHR/Fetch、导航交接和表单重现分支都能按通用输入触发。在已核对的这些函数中，没有按网易域名或按钮“登 录”文字启用处理的分支；动态提交入口有明确写出的域名例外是 GAIA。要辨认网易某次实际登录，先在同一次 Chrome 运行中记录源 frame、提交指示事件和新文档的可见表单，再对照上表。单从网址里的 `#/email` 或最终出现的气泡，无法判定那次是 XHR、同文档导航还是父页重载。[动态提交与 GAIA 例外](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L881-L929) · [可见表单的结果分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1555-L1626)

### 4. 已判定成功，为什么有时提示保存，有时提示更新，有时没有气泡

首先选择相似记录，然后比较实际要保存的密码。通常会按用户名查找，空用户名和弱匹配还有专门分支；符合条件时可以用旧密码辅助辨认改密目标。浏览器会在可用的本地配置文件存储和账号存储中分别求状态，然后合并。合并顺序是 `AUTOMATIC_SAVE`、`EQUAL_TO_SAVED_MATCH`、`UPDATE`、`NEW_LOGIN`。例如，一处存储已经有相同密码，另一处单看需要更新，两者合并为已匹配，通常不会再询问更新。[选择可更新记录](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_util.cc#L421-L487) · [计算与合并候选状态](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_save_manager_impl.cc#L162-L236)

| 已有凭据和本次提交 | 典型决策 |
| --- | --- |
| 新账号，没有相似凭据 | 得到 `NEW_LOGIN`，普通用户输入的密码会进入询问保存的路径。 |
| 命中可更新账号，密码变了 | 得到 `UPDATE`。询问更新的判断优先于“密码由 Chrome 生成”的分支，以免静默覆盖已有密码。 |
| 同一精确匹配账号，密码相同 | 得到 `EQUAL_TO_SAVED_MATCH`，通常无须再次询问。成功使用已有密码仍有自己的后续处理。 |
| 满足条件的弱匹配，密码相同 | 可得到 `AUTOMATIC_SAVE`，为当前来源保存更精确的副本。若弱匹配的密码变了，匹配逻辑会重新判断是否应作为另一账号处理。 |
| Chrome 生成并已预保存的新密码 | 代码区分临时生成记录和普通已有记录；在无需更新其他密码的成功路径上可以完成保存，UI 可给出自动保存反馈。 |

在到达桌面 UI 前还有两道检查。暂存时，Chrome 按来源和表单 URL 检查是否允许保存与填充，并记住结果；判定登录成功后还会检查存储过滤策略与这次提交记录的保存许可。任一条件阻止保存时就结束跟踪。[暂存时记录许可](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1075-L1080) · [成功后的策略检查](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1717-L1737)

能否自动展开桌面气泡，还取决于 UI 策略：允许显示气泡的页面 URL、桌面 UI 委托是否存在，以及新增保存时的“此站点永不保存”或多次关闭提示的抑制条件。更新有自己的 UI 入口。日志中的 `Decision: ASK the user` 表示服务层已请求询问，排查实际气泡时还要看 `ManagePasswordsUIController`。[询问或自动保存](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L237-L273) · [成功后的保存决策](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1717-L1768) · [桌面客户端分派](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/chrome_password_manager_client.cc#L383-L426) · [新增和更新气泡](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/ui/passwords/manage_passwords_ui_controller.cc#L247-L304) · [新增气泡抑制策略](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/ui/passwords/manage_passwords_ui_controller.cc#L1160-L1181)

<a id="chrome-parity"></a>

## 三、在固定版本上复现同一决策

**基准为桌面 Chrome 158.0.8127.36，Chromium 提交为 `14d6f648e8cd7ad750a4044200ce94d3321be260`。** 前两节给出了两条链路。复现时按下面的输入与回调顺序运行，分别比较字段角色、候选顺序、实际填值、提交归属、保存决策和气泡状态。若需要逐分支相同，以这个提交中的函数及其调用者作为执行依据。相同网页在不同的预测、密码库或实验配置下本来就可能产生多个合法结果。[解析器输入和返回值](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.h#L88-L126) · [填充与保存解析入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.h#L169-L213)

### 1. 两次运行需要相同的输入

| 输入 | 记录或固定什么 | 漏掉后容易误判的差异 |
| --- | --- | --- |
| 构建与配置 | 固定提交、桌面平台、品牌构建、语言区域、有效功能开关及参数。记录是否无痕、是否要求设备验证、保存和填充策略、弹窗拒绝记录。使用上游测试时延用该 fixture 的客户端返回值与 `ScopedFeatureList`。 | 同一条凭据可以立即预填、等待用户选择，或仅保留入口。编译默认值与一次实际 Chrome 运行的实验配置可能不同。[桌面填充条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_filling.cc#L211-L281) · [用户名筛选与自动聚焦开关](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/common/password_manager_features.cc#L44-L78) · [气泡抑制](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/ui/passwords/manage_passwords_ui_controller.cc#L1160-L1181) |
| 文档、frame 和字段 | 每次文档提交分配一个比对用的文档序号，记录 frame 树、driver、是否主 frame、页面 URL、主 frame 来源、表单 action 及其是否为空。保留字段原顺序、原生类型、名字、标签、`autocomplete`、实际输入和当前值、可聚焦性、只读状态、交互标志。用固定版本的 `FormData` / `FormFieldData` 快照重放解析器可避免遗漏字段。 | 同名控件可以在两个 frame 或前后两份文档中同时出现。浏览器匹配 manager 按 driver 与表单 renderer ID；网页字段名不能充当该身份。跨两次运行对齐“同一角色的对象”并保留新建/替换关系，原始数值 ID 可不同。[表单全局身份](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/core/common/form_data.h#L143-L181) · [字段身份](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/core/common/form_field_data.h#L157-L181) · [用户输入记录](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/core/common/form_field_data.h#L440-L461) · [DoesManage](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L371-L397) |
| 预测与解析 | 指定 `kFilling` 或 `kSaving`、已存用户名集合、模型按字段给出的类型、完整服务端预测及其中的 override。记录“未提供”、空结果、结果到达和超时回调的次序。用 `set_model_predictions`、`set_server_predictions` 或全新的无预测解析器构造相同输入。 | 同一 HTML 可能先经启发式解析，再按新到达的预测解析。预测等待器的上限是 500 ms，超时后仍可能收到完成回调。字段解析用例应直接比较返回的字段 ID、用户名检测方法、`only_for_fallback` 与禁止建议的字段集合。[预测注入入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.h#L169-L208) · [预测优先级与覆盖](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser.cc#L1385-L1450) · [等待器及回调](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_prediction_waiter.h#L20-L37) |
| 存储与 UI 初态 | 准备虚构的个人配置文件库和账号库。逐条固定 `signon_realm`、匹配类型、用户名、密码、所在库、最近使用时间、是否禁止该站保存。记录查询完成顺序、焦点、光标与选区、用户是否编辑、是否已填充或预览、已有弹层。对照普通密码列表时固定通行密钥、生成密码等其他建议的输入。 | 同名不同密码和跨库重复记录会改变候选；一库已匹配而另一库需更新会改变是否询问。仅比较页面上的输入值无法定位这些差异。[匹配与去重](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_util.cc#L319-L362) · [候选生成接口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L467-L550) · [跨库决策](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_save_manager_impl.cc#L162-L236) |
| 事件流 | 保留有序编号、来源 driver、对象身份、事件参数、异步回调完成点。区分真实编辑、粘贴、脚本赋值、预填、接受候选、原生提交、XHR/Fetch 完成、元素隐藏或删除、同文档导航与完整导航。每次导航带上发起方、链接点击标记、transition 及提交后的可见表单快照。 | “表单消失 → 请求完成”和“请求完成 → 表单消失”在不同观察器配置下走不同回调；按回调到达顺序处理。调试时用 fixture 的执行队列、断点或 mock 时钟推进到指定条件。[输入回调投递](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L268-L312) · [消失与异步信号](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L130-L175) · [导航分类](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/content/browser/form_submission_tracker_util.cc#L12-L35) |

**复用入口。** 要复现字段分类，从 `FormDataParser::ParseAndReturnParsingResult` 和 `FormParserTest` 开始。要复现已有凭据的展示顺序，用 `PasswordSuggestionGenerator::GetSuggestionsForDomain`，传入填写数据、筛选串和各类建议的显示开关。要复现是否提示保存，使用 browser 侧 `PasswordManager`，接入 driver、客户端、密码库和 UI 委托。若输入是网页操作，保留 Blink、`AutofillAgent` 和 `FormSubmissionTracker` 的事件生产路径，使用 `PasswordManagerBrowserTest` 驱动真实文档。仅复制最终的“显示气泡”判断会丢失前三个组件已经做出的决定。[解析器测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L905-L936) · [候选生成测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator_unittest.cc#L584-L617) · [密码管理器提交测试](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L930-L972) · [真实浏览器中的表单提交](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L379-L405)

### 2. 状态归属、覆盖和失效

下表的左列是源码中的状态所有者。同一事件可能同时更新渲染器与浏览器的不同对象。尤其要区分渲染器保存的表单快照、浏览器暂存的待保存凭据和导航后接管的 manager。

| 所有者与状态 | 建立或更新 | 被替换、清除或消费 |
| --- | --- | --- |
| 渲染器 `FormSubmissionTracker::last_interacted_` | 编辑任务执行时重新按字段 ID 找控件，核对仍属该 frame；有所属表单就跟踪表单，否则跟踪该控件。更新前清掉先前交互状态，提取新的 `saved_state`。同一已跟踪表单的脚本改值可刷新快照。 | 新交互的异步投递会使前一个待执行的弱回调失效；文档提交会重置跟踪。在已取得快照并完成分发的 XHR/同文档导航路径还会重置交互对象、观察器及提交历史。[交互及任务归属](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L230-L312) · [完成后清理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L444-L479) · [刷新快照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L656-L698) |
| 渲染器 `submission_triggering_events_`、`submitted_forms_` | 前者保存当前交互期间的请求完成、导航、自动填充或元素消失等信号。后者按表单 renderer ID 记录已分发的来源集合。`WillSendSubmitEvent` 在页面提交处理器改变表单前取快照，稍后的 `WillSubmitForm` 可再次到达。 | 同一来源在映射中重复出现时返回；密码路径比较不同来源时先移除 `FORM_SUBMISSION` 和 `PROBABLY_FORM_SUBMITTED`，再判断剩余来源数是否超过 1。`OnFormNoLongerSubmittable` 清空提交历史，单纯重置 `last_interacted_` 并不会清空该映射。[两个原生提交回调](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L383-L418) · [去重规则与映射上限](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L541-L601) · [清空提交历史](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.h#L95-L102) |
| 渲染器 `PasswordAutofillAgent` 的字段映射与建议状态 | 收到填充数据后，按控件 ID 记住账号/密码对应关系和供用户选择的凭据；`wait_for_username` 可以阻止加载时写值，同时保留映射。后续按焦点、触发来源、用户是否编辑、可编辑性、光标和选区决定是否生成请求。 | 新文档即将提交时 `CleanupOnDocumentShutdown` 清字段映射、预测禁用字段、已填充集合、查询状态等；最外层 frame 的这条路径还重置用户手势门控。原控件被替换时按新 ID 重新定位。[导航开始时的处理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1606-L1629) · [先保存映射再决定预填](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1655-L1680) · [文档清理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1936-L1953) |
| 浏览器 `PasswordFormManager`，所属 driver 和表单 ID | 发现新表单时建立或匹配 manager；存储和预测就绪后按填充模式解析。更新输入或收到提交时按保存模式重算，成功才设置 `is_submitted_` 并生成 pending credentials。查询尚未完成时，手动保存回退路径会提前返回。 | 值被删空且保存解析失败时，当前 manager 取消提交状态；另一个 manager **成功暂存**后，其余缓存 manager 被标记为未提交。当前尝试失败不能直接推断此前另一个表单已被替换。[缓存查找](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_cache_impl.cc#L31-L51) · [暂存成功与失败](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1057-L1125) · [竞争表单](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1248-L1289) |
| 浏览器 `PasswordManager::possible_usernames_` | 用 driver ID 与字段 ID 区分候选，更新值和时间，保留 realm、用户名标记及疑似 OTP 状态。关联密码表单时排除不匹配域、空值、过期值以及不满足例外的 OTP。 | 此版本判定 `now - last_change > 5 分钟` 才算过期；恰好 5 分钟仍要检查其余条件。暂存成功后移除属于该表单的候选；不可能由提交引发的主文档导航、登录成功路径还会清理候选集合。[更新时间](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L998-L1025) · [比较运算](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/possible_username_data.cc#L49-L54) · [时限](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_constants.h#L34-L39) · [候选筛选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L1551-L1589) · [成功后的清理](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1639-L1652) |
| 浏览器 `PasswordManager::owned_submitted_form_manager_` | 对可能由提交引发的主文档导航，从旧缓存移出已提交的 manager，再清理各表单及预测缓存。`GetSubmittedManager` 优先返回已经移出的对象，否则查询当前缓存。 | 确定登录失败时重置；成功且请求 UI 处理时转移所有权给 UI，静默保存路径也消费该对象。`OnLoginPotentiallyFailed` 本身不执行同样的重置。阻止保存的策略分支也可在气泡出现前终止跟踪。[跨导航交接](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L790-L806) · [获取与移交](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1905-L1958) · [失败与可能失败](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1772-L1804) · [成功与所有权](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1717-L1772) |
| 桌面 `ManagePasswordsUIController` | 客户端收到保存或更新请求后检查 URL 与 UI 委托；新增和更新分别进入各自的 pending UI 状态。 | 服务层的询问请求、UI 请求展开气泡、用户点击确认、凭据写入是不同检查点。对照时分别检查；新增保存可因站点屏蔽或反复关闭被抑制。[新增/更新 UI](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/ui/passwords/manage_passwords_ui_controller.cc#L247-L304) · [气泡策略](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/ui/passwords/manage_passwords_ui_controller.cc#L1160-L1181) |

**三个需要保留顺序的判断。**

1. **选择提交快照。** `GetSubmittedForm` 在 `kAutofillReplaceFormElementObserver` 开启时直接返回缓存，可以为空。开关关闭时，`FRAME_DETACHED` 也只读缓存；其余情况可重新提取，但存在与提交对象匹配的缓存时优先返回缓存。`DOM_MUTATION_AFTER_AUTOFILL` 在 `FireFormSubmission` 中还会先直接通知密码组件一次，随后才尝试取表单及按来源分发。重放时保留这条直接通知和后续资格判断。[直接通知与普通分发](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L424-L456) · [如何取快照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L602-L654) · [观察器默认值](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/core/common/autofill_features.cc#L1011-L1016)
2. **交接主文档。** 对已提交的非同文档主 frame 导航，上游谓词等价于 `renderer_initiated && !forward_back && (form_submit_transition || !initiated_by_link_click)`。因此要给重载样本标明发起方；用户点浏览器刷新、点击普通链接、网页脚本在登录后调用 `location.reload()` 分别构造不同输入。谓词成立仅决定是否可交接 manager。[导航回调入口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/content/browser/content_password_manager_driver_factory.cc#L95-L108) · [完整谓词](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/content/browser/form_submission_tracker_util.cc#L12-L35)
3. **检查结果文档。** 先检查自动保存资格和导航 HTTP 错误，再检查报告来自主 frame 还是原提交 frame。`AreFormsSimilar` 依次检查显式有效且相等的 action、用户名与密码字段名同时匹配、任一字段值等于原非空用户名。命中相似表单后，`AreLoginFieldsIdentical` 另查表单 renderer ID、已知用户名/密码控件 ID 是否仍在，以及 `kCheckIfSubmittedFormIdenticalToObserved`。身份判定成立则继续等待；特定改密表单清空可以继续判成功；其余相似表单重现则失败。动态提交走 `OnDynamicFormSubmission` 的另一条路径。[相似判断](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_form_manager.cc#L267-L295) · [身份与开关](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L205-L233) · [渲染后的分支顺序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1533-L1626) · [动态提交](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L881-L930)

**从暂存到询问保存的提前返回。** 可给以下判断分别设置断点，保留第一个命中的条件；最后一行只有在前面的检查放行后才决定如何保存。

| 入口 | 此处按什么顺序处理 |
| --- | --- |
| `ProvisionallySaveForm` | ① 已收到 `NotifyStorePasswordCalled` 时返回；该通知也会丢弃现有 manager，主文档导航会清此标记。② 先前暂存的 URL 与当前 URL 主机相同且从加密 scheme 转为非加密时返回。③ 按 driver、表单 ID 查找，缺少时尝试新建 manager；创建失败则返回。④ 手动回退要求查询已完成。⑤ 调用该 manager 的保存解析，成功才清理竞争候选并缓存本次 URL。[暂存与清理顺序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1207-L1291) · [store 通知](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1305-L1308) · [重置标记](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L790-L806) · [scheme 判断](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1526-L1531) |
| `IsAutomaticSavePromptAvailable` | 依次要求有已提交 manager、若调用者指定了 manager 则必须是同一个、该 manager 的匹配查询已完成、pending 记录的 `only_for_fallback` 为假。这里返回真仍要由当前事件的调用者继续判断。[完整资格函数](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1489-L1524) |
| `OnLoginSuccessful` | 普通新增要检查客户端可用存储与可恢复错误分支；更新有独立条件。随后按存储过滤策略及提交时的保存许可检查。进入 `ShouldPromptUserToSavePassword` 后，更新首先要求询问；否则生成密码可直接保存；匹配类型中非 Android realm 的 affiliated、PSL 或 grouped 可直接保存；剩余情况返回 `IsNewLogin()`。询问路径分别把 manager 和“是否更新”传给客户端；静默路径取得 manager 所有权并调用 `Save()`。[成功后的条件和出口](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1678-L1768) · [是否询问的完整分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L237-L272) |

### 3. 两条逐步对照的轨迹

**轨迹 A · 点击用户名框，看见三个账号，选择其中一个。** 采用可编辑且能识别的用户名栏 U、当前密码栏 P。当前文档可见，尚未编辑 U，个人配置文件中有同源密码；三条候选为首选 `username`、附加项 `foo` 和 `bar`。固定为等待用户选择、无生物验证、无其他类型建议。下面的 U/P 是对两次运行中对应控件的别名。候选生成和填写是两个独立断言。[候选 fixture 与精确次序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator_unittest.cc#L584-L617) · [先存字段映射](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1655-L1680)

| 步骤 | 送入 Chrome 的事件或条件 | 本步应比较的结果 |
| --- | --- | --- |
| A1 | U/P 的表单已解析，凭据查询完成；对该表单下发填充数据 | 同一个 driver 下的 U/P 被映射到这组凭据。因等待选择，此步结束时 U/P 仍为空。 |
| A2 | 用户点击未编辑的 U | 触发来源为 `kFormControlElementClicked`；用户名筛选串为空。改变一个输入做反例：若用户手动输入 `b` 且光标在末尾、用户名过滤启用，编辑路径应产生前缀 `b`。[完整列表条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/suggestion_properties.cc#L109-L136) · [请求与前缀](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L1832-L1893) |
| A3 | 用空前缀进入普通密码建议生成器 | 在该上游 fixture 中，完整类型与顺序是密码项 `username`、`bar`、`foo`、分隔符、管理密码入口。首选先加入，只有其后的密码项按显示文本排序。用前缀 `b` 复核时，密码项只剩 `bar`。[过滤](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L124-L148) · [排序范围](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator.cc#L223-L250) |
| A4 | 保持同一文档，从 U 接受 `bar`；用 fixture 中 `bar` 对应的测试密码比对 | 预览与接受分别记录。接受后原 U 的实际值为 `bar`，原 P 的实际值为该凭据密码。若改为在 P 接受且 U 已有手输非空值，检查保留 U、填写 P 的分支。[接受候选](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_autofill_manager.cc#L344-L372) · [最终填值条件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L916-L944) |

**轨迹 B · 登录密码标成 `new-password`，随后出现新增保存提示。** 在空密码库和允许保存的客户端上，复用 `MakeFormWithOnlyNewPasswordField`。这个 fixture 保留用户名字段，唯一的密码栏标成 `new-password`。先运行浏览器进程的判定用例，再用真实浏览器的 iframe 或 Fetch 用例补验上游事件产生过程。[fixture 字段](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L611-L669) · [保存与最终存储断言](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L930-L972)

| 步骤 | 事件或条件 | 本步应比较的结果 |
| --- | --- | --- |
| B1 | 同一 driver 上依次报告 parsed、rendered；等到 `HaveFormManagersReceivedData` 成立 | manager 已对应原表单，空库查询完成；尚未产生这次的保存请求。 |
| B2 | 提交用户填入的用户名和新密码栏，两者非空，OTP 检查不命中 | `kSaving` 解析保留新密码，`ProvisionallySave` 成功；该 manager 标为已提交，空库得到 `NEW_LOGIN`。此时可检查 pending 的 realm、用户名和待保存值。 |
| B3 | 按该上游用例，继续报告空的 parsed 和 rendered 列表，让任务队列推进；真实跨文档重放另记录前述导航谓词和 manager 所有权转移 | 通过保存资格及结果文档检查，客户端收到新增询问。上游单元测试捕获 `PromptUserToSaveOrUpdatePassword` 的 manager；要验证用户在桌面看见气泡，另在 `browser_tests` 中断言 `WaitForAutomaticSavePrompt`。[浏览器端资格及结果](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1489-L1626) · [UI 层上游断言](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L379-L400) |
| B4 | 模拟用户明确接受，对捕获的 manager 调用 `Save()` 并等待存储完成 | 在提交表单的 `signon_realm` 下出现一条记录，原新密码值进入存储记录的当前密码。以同用户名、同密码的精确匹配再提交时，对照重复保存抑制用例。[保存后逐字段检查](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L958-L972) · [已有相同凭据](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L1553-L1602) |

### 4. 用这些反例判定首个不一致点

每行先恢复对应 fixture 的初态。表中写的是**应断言的层级**：渲染器报告一次事件、客户端接到询问、自动气泡可见，这三个断言不能相互替代。

| 只改变这个条件 | 先检查的状态 → 预期结果 | 上游参照 |
| --- | --- | --- |
| 注入与 HTML 标记矛盾的服务端预测，或将模型结果从完整改为不完整 | 先比较 `kFilling/kSaving` 的解析返回字段；冲突、覆盖或回退由解析器决定。直接逐项采用上游 fixture 的字段与期望 ID。 | [服务端预测与标记冲突](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L3032-L3046) · [完整与不完整模型预测](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L3583-L3700) |
| 同一批候选，在未编辑的用户名框点击，随后手输前缀；再把光标移到文本中间 | 比较触发来源、光标和传入的前缀；点击路径可展示完整列表，编辑路径启用过滤时按前缀筛选，要求光标在末尾的触发在选区或光标不合要求时收起。 | [光标规则](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/suggestion_properties.cc#L78-L105) · [展示守卫](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/autofill_agent.cc#L1694-L1738) · [轨迹 A 的候选列表](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator_unittest.cc#L584-L617) |
| 库查询还没完成就输入密码；另一次先输入再删除密码 | 前者仍可进入 `PasswordManager::ShowManualFallbackForSaving`，空 manager 会使其调用客户端的 `HideManualFallbackForSaving` 并返回，客户端的 `ShowManualFallbackForSaving` 调用次数应为零；后者在新快照无可保存值时撤销当前提交，隐藏手动回退，随后提交空表单不应询问保存。 | [管理器与客户端的分派](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1999-L2045) · [查询未完成](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L1777-L1795) · [删除密码](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L1797-L1835) |
| 同页两张表单 A、B 分别输入；在 B 里形成有效暂存，或让 B 没有可保存值 | 前者在 B 暂存成功后清掉缓存中 A 的提交标志；后者在 B 暂存失败处返回，不执行这一步。比较两个 manager 的标志，再检查 `GetSubmittedManager` 选谁。 | [失败返回与竞争清理顺序](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1248-L1289) · [选择已提交对象](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1905-L1912) |
| XHR 完成后保留原表单；另一次让被跟踪的字段消失。Fetch 使用已填写、未填写两组 | 先比被跟踪对象和可聚焦性，再比分发来源。XHR 成功但表单仍可用时不会仅凭响应报告成功提交；上游 Fetch 网页的已填组出现自动保存提示，未填组无提示。 | [仍可见的渲染器用例](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker_browsertest.cc#L855-L872) · [Fetch 正例](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L889-L919) · [Fetch 反例](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L951-L978) |
| 同一表单先有原生提交，再有动态成功；两个原生回调均到达 | 先比较同一来源的去重，再比较 `FORM_SUBMISSION` 与动态信号的不同含义。有效的原生提交可以暂存；仅曾收到原生提交不会据此吞掉第一个动态成功信号。 | [原生回调与去重](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L383-L418) · [分发来源集合](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/form_submission_tracker.cc#L541-L596) · [密码组件分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/autofill/content/renderer/password_autofill_agent.cc#L2097-L2124) |
| 源 iframe 已提交，先由兄弟 frame 上报空表单列表，再由源 frame 或主 frame 报告结果 | 同样的空列表，兄弟 frame 被排除；源 frame 或主 frame 可进入结果判断。在允许保存且其他条件满足的上游 fixture 中才收到询问。 | [兄弟 frame 对照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L6038-L6070) · [主 frame 对照](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L6071-L6105) |
| 普通链接、浏览器刷新或后退，与渲染器发起的登录后导航对比 | 首先比较三项导航参数和交接时的 manager，而不是只比最终 URL。对应上游链接、浏览器刷新和后退用例均无自动保存气泡。 | [链接点击](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L1004-L1037) · [浏览器刷新](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L1374-L1393) · [后退](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L1998-L2027) |
| 导航后新建一张与原表单相似的登录表单；另一组为重新出现但已清空的改密表单 | 首先比 `AreFormsSimilar`、原/新 ID 及字段值；上游前者无保存提示，后者可以出现更新或保存提示。 | [两个实际网页反例](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L401-L422) · [结果分支](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager.cc#L1588-L1626) |
| 同样的成功提交，改变库中的用户名、密码或弱匹配类型 | 先比每个库选中的相似记录与各自的状态，再比合并后的状态和提示类型。例如同用户名的精确记录仅密码变更时可询问更新；一库已精确匹配且另一库需要更新时，合并为 `EQUAL_TO_SAVED_MATCH`。 | [单库与跨库优先级](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_save_manager_impl.cc#L162-L236) · [两库均需更新的用例](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_save_manager_impl_unittest.cc#L1748-L1810) |

### 5. 取出参照版本，运行上游断言

以下为 **Windows PowerShell** 示例。使用新的专用工作目录，并先按该标签的 Windows 构建说明安装 `depot_tools`、Visual Studio 和对应 SDK。将 `depot_tools` 放在 PATH 前部，使用本地 Visual Studio 时设置 `DEPOT_TOOLS_WIN_TOOLCHAIN=0`。首次在 `cmd.exe` 中运行 `gclient`，让它装好 Windows 依赖，再打开继承这些环境变量的 PowerShell 运行下列命令。两个目标分别检验浏览器组件和带网页、导航、气泡的桌面链路。编译得到该提交的 Chromium；要对照某次正式 Chrome 运行，还需要该次运行的输入和有效配置。[Windows 构建说明](https://github.com/chromium/chromium/blob/158.0.8127.36/docs/windows_build_instructions.md) · [组件测试目标](https://github.com/chromium/chromium/blob/158.0.8127.36/components/BUILD.gn#L285-L300) · [组件测试源文件](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/BUILD.gn#L540-L563) · [浏览器测试目标](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/test/BUILD.gn#L1314-L1323) · [密码浏览器测试源文件](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/BUILD.gn#L544-L557)

```powershell
# 从新建的专用空目录开始，fetch 完成后生成 src 子目录。
fetch --nohooks chromium
if ($LASTEXITCODE) { throw 'fetch chromium failed' }
Set-Location src
$chromiumRevision = '14d6f648e8cd7ad750a4044200ce94d3321be260'
git fetch origin refs/tags/158.0.8127.36
if ($LASTEXITCODE) { throw 'tag fetch failed' }
git checkout --detach $chromiumRevision
if ($LASTEXITCODE) { throw 'checkout failed' }
gclient sync --revision "src@$chromiumRevision"
if ($LASTEXITCODE) { throw 'dependency sync failed' }
if ((git rev-parse HEAD) -ne $chromiumRevision) { throw 'unexpected revision' }
gn gen out/PasswordParity
if ($LASTEXITCODE) { throw 'gn gen failed' }
autoninja -C out/PasswordParity components_unittests browser_tests
if ($LASTEXITCODE) { throw 'build failed' }
```

在同一个 `src` 目录中运行下列四组。第一组把密码栏角色、单码元回退、模型和覆盖规则单独核对，保存组另含跨库更新。`--gtest_list_tests` 可查看参数化用例的具体后缀。过滤器中的 `/*` 保留各参数实例。每组使用新的摘要文件，命令会检查目标用例确实有执行记录且全部成功，防止过滤器拼错时将零用例误报为通过。[参数化套件注册](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L7393-L7395) · [测试启动器结果格式](https://github.com/chromium/chromium/blob/158.0.8127.36/base/test/launcher/test_results_tracker.cc#L595-L630)

```powershell
$outDir = (Resolve-Path 'out/PasswordParity').Path
$runDir = New-Item -ItemType Directory -Path (Join-Path $outDir ([guid]::NewGuid().ToString()))
$groups = @(
    @{ name = 'parsing'; exe = 'components_unittests.exe'; cases = @(
        'FormParserTest.OnlyPasswordFields',
        'FormParserTest.PasswordsWithLengthOneAreSavedOnlyOnManualFallback',
        'FormParserTest.ModelPredictions_Incomplete',
        'FormParserTest.ModelPredictionsAndManualOverrides') },
    @{ name = 'suggestions'; exe = 'components_unittests.exe'; cases = @(
        'PasswordSuggestionGeneratorTest.PasswordSuggestions_MultipleAdditionalLogins') },
    @{ name = 'saving'; exe = 'components_unittests.exe'; cases = @(
        '*PasswordManagerTest.FormSubmitWithOnlyNewPasswordField/*',
        '*PasswordManagerTest.DontSaveAlreadySavedCredential/*',
        '*PasswordManagerTest.NoManualFallbackWhenFetchIsPending/*',
        '*PasswordManagerTest.FormSubmittedOnIFrame/*',
        'MultiStorePasswordSaveManagerTest.UpdateInBothStores') },
    @{ name = 'desktop'; exe = 'browser_tests.exe'; cases = @(
        'PasswordManagerBrowserTest.PromptForFetchSubmitWithoutNavigation',
        'PasswordManagerBrowserTest.NoPromptForFetchSubmitWithoutNavigationWithUnfilledForm',
        'PasswordManagerBrowserTest.NoPromptWhenReloading') }
)
foreach ($group in $groups) {
    $summary = Join-Path $runDir.FullName ($group.name + '.json')
    $filter = $group.cases -join ':'
    $exePath = Join-Path $outDir $group.exe
    & $exePath "--gtest_filter=$filter" "--test-launcher-summary-output=$summary" '--test-launcher-retry-limit=0'
    if ($LASTEXITCODE -ne 0) { throw "Test launcher failed: $($group.name)" }
    $report = Get-Content -LiteralPath $summary -Raw | ConvertFrom-Json
    $results = $report.per_iteration_data[0].PSObject.Properties
    foreach ($pattern in $group.cases) {
        $matched = @($results | Where-Object { $_.Name -like $pattern })
        if (!$matched.Count) { throw "No test ran for $pattern" }
        foreach ($entry in $matched) {
            $attempts = @($entry.Value)
            if (!$attempts.Count -or @($attempts | Where-Object { $_.status -ne 'SUCCESS' }).Count) {
                throw "Unexpected result for $($entry.Name)"
            }
        }
    }
}
```

**怎样定位首次差异。** 在两次执行中使用同一组虚构凭据，为有意义的事件编号。在保存路径逐步记录 `(事件序号，文档及 driver，表单与字段，来源，解析后的角色，已提交 manager，pending 状态，客户端询问类型，UI 状态)`；在建议路径另记 `(焦点字段，触发来源，筛选串，有序建议类型与账号，实际填入的字段)`。解析有差异就从 `FormDataParser` 的快照、模式和预测开始；解析相同但列表不同就检查触发条件及排序；列表相同但没有保存请求则对齐最近交互、去重、导航交接和存储查询；客户端均询问但只有一方弹窗才检查 UI。`chrome://password-manager-internals/` 的日志能帮助定位回调；没有公开记录的内部字段可在对应固定源码测试中断言或在调试构建中读取。

**验证边界。** 上述方法分别提供原实现、样本输入和可执行断言。本文已静态核对上游函数、测试注册、断言和构建目标；本次文档工作没有构建 Chromium 或运行以上二进制。前文隔离配置的 Chrome 158 实验属于特定场景的观察。对另一套实现，只有在同一输入及配置下实际比较过的检查点，才有运行一致性证据。

## 用上游测试定位分支

| 要核实的判断 | 固定版本下可阅读的测试 |
| --- | --- |
| 没有填充数据，或一个站点存有多个账号时，候选里有什么 | [没有填充数据](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator_unittest.cc#L471-L483) · [一个以上的已存账号](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_suggestion_generator_unittest.cc#L555-L617) |
| `autocomplete` 如何影响字段角色，OTP 与预测冲突怎么处理 | [TestAutocomplete](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L905-L936) · [OTP](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L1092-L1124) · [预测与标记冲突](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/form_parsing/form_data_parser_unittest.cc#L3032-L3060) |
| 新密码栏能否保存、重复密码是否会反复询问 | [FormSubmitWithOnlyNewPasswordField](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L930-L972) · [DontSaveAlreadySavedCredential](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L1553-L1602) |
| 用户名、临时验证码与密码分多步出现 | [分步登录的服务端预测](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L5354-L5418) · [密码页含验证码](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L5577-L5644) |
| 登录动作分别来自脚本、异步请求和不同 frame | [动态表单](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L523-L558) · [Fetch 且没有导航](https://github.com/chromium/chromium/blob/158.0.8127.36/chrome/browser/password_manager/password_manager_browsertest.cc#L889-L919) · [iframe 提交](https://github.com/chromium/chromium/blob/158.0.8127.36/components/password_manager/core/browser/password_manager_unittest.cc#L6038-L6105) |

<details>
<summary>原码摘录的版权与许可证</summary>

上文三个 C++ 片段分别摘自 `password_autofill_agent.cc`（2013）、`password_save_manager_impl.cc`（2019）和 `form_submission_tracker.cc`（2017）。版权归 The Chromium Authors。每段原码都依赖 Chromium 自身的类型或状态。HTML 为说明场景的示例。[Chromium 源码许可证](https://github.com/chromium/chromium/blob/158.0.8127.36/LICENSE)

```text
// Copyright 2015 The Chromium Authors
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
//    * Redistributions of source code must retain the above copyright
// notice, this list of conditions and the following disclaimer.
//    * Redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer
// in the documentation and/or other materials provided with the
// distribution.
//    * Neither the name of Google LLC nor the names of its
// contributors may be used to endorse or promote products derived from
// this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

</details>
