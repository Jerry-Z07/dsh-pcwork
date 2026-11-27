// pointer_probe —— 合成指针（pen / touch）注入可行性探针
//
// 回答一个问题：InjectSyntheticPointerInput 投出的点击，目标应用是否当成真实点击处理，
// 以及注入进程的完整性级别、目标窗口是否在前台、窗口类（Win32 / Chromium / Electron）是否影响结果。
//
// 三种用法：
//   --list                 列出可见顶层窗口（类名、标题、pid、IL、矩形），用于现场挑选目标，不依赖任何既有笔记
//   --self                 自建窗口，向自己注入，打印收到的 WM_POINTER* 序列（验证注入链路本身可用）
//   --hwnd/--class/--title 向目标注入，打印注入结果与目标侧可观测变化（标题、焦点、编辑框选区）
// 另有 --uia 对照臂：在同一个点上用 UIA（ElementFromPoint → InvokePattern）触发一次，作为「语义档」基线。
//
// 安全阀：注入前校验该点命中的窗口确属目标（含子窗口），否则中止，避免把点击打到用户其它窗口上。

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <ole2.h>
#include <UIAutomation.h>
#include <cstdio>
#include <cstdarg>
#include <cstdlib>
#include <cwctype>
#include <string>
#include <vector>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "uiautomationcore.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")

static FILE* g_log = nullptr;

static void Emit(const char* fmt, ...)
{
    char buf[4096];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    fputs(buf, stdout);
    fflush(stdout);
    if (g_log != nullptr) {
        fputs(buf, g_log);
        fflush(g_log);
    }
}

static std::string Utf8(const std::wstring& w)
{
    if (w.empty()) return std::string();
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n > 0 ? (size_t)n : 0, '\0');
    if (n > 0) WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr, nullptr);
    return s;
}

static const char* IntegrityName(DWORD rid)
{
    switch (rid) {
    case SECURITY_MANDATORY_UNTRUSTED_RID: return "Untrusted";
    case SECURITY_MANDATORY_LOW_RID: return "Low";
    case SECURITY_MANDATORY_MEDIUM_RID: return "Medium";
    case SECURITY_MANDATORY_MEDIUM_PLUS_RID: return "MediumPlus";
    case SECURITY_MANDATORY_HIGH_RID: return "High";
    case SECURITY_MANDATORY_SYSTEM_RID: return "System";
    default: return "Other";
    }
}

// 读进程令牌里的完整性 SID，失败返回 -1。
static DWORD ProcessIntegrity(HANDLE hProc)
{
    HANDLE tok = nullptr;
    if (!OpenProcessToken(hProc, TOKEN_QUERY, &tok)) return (DWORD)-1;
    DWORD len = 0;
    GetTokenInformation(tok, TokenIntegrityLevel, nullptr, 0, &len);
    if (len == 0) { CloseHandle(tok); return (DWORD)-1; }
    std::vector<unsigned char> buf(len);
    DWORD rid = (DWORD)-1;
    if (GetTokenInformation(tok, TokenIntegrityLevel, buf.data(), len, &len)) {
        TOKEN_MANDATORY_LABEL* ml = (TOKEN_MANDATORY_LABEL*)buf.data();
        DWORD* subs = (DWORD*)GetSidSubAuthority(ml->Label.Sid,
            (DWORD)(UINT)GetSidSubAuthorityCount(ml->Label.Sid)[0] - 1);
        if (subs != nullptr) rid = *subs;
    }
    CloseHandle(tok);
    return rid;
}

static DWORD WindowIntegrity(HWND hwnd)
{
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (h == nullptr) return (DWORD)-1;
    DWORD rid = ProcessIntegrity(h);
    CloseHandle(h);
    return rid;
}

static std::wstring Title(HWND hwnd)
{
    wchar_t buf[512];
    int n = GetWindowTextW(hwnd, buf, (int)(sizeof(buf) / sizeof(buf[0])));
    return std::wstring(buf, n > 0 ? (size_t)n : 0);
}

static std::wstring ClassOf(HWND hwnd)
{
    wchar_t buf[256];
    int n = GetClassNameW(hwnd, buf, (int)(sizeof(buf) / sizeof(buf[0])));
    return std::wstring(buf, n > 0 ? (size_t)n : 0);
}

static bool ClassContains(HWND hwnd, const std::wstring& needle)
{
    if (needle.empty()) return false;
    std::wstring cls = ClassOf(hwnd);
    return cls.find(needle) != std::wstring::npos;
}

static bool TitleContains(HWND hwnd, const std::wstring& needle)
{
    if (needle.empty()) return false;
    std::wstring t = Title(hwnd);
    return t.find(needle) != std::wstring::npos;
}

// 目标线程当前的焦点窗口，跨进程可读。
static HWND ThreadFocus(HWND hwnd)
{
    DWORD pid = 0;
    DWORD tid = GetWindowThreadProcessId(hwnd, &pid);
    GUITHREADINFO gi = { sizeof(GUITHREADINFO) };
    if (!GetGUIThreadInfo(tid, &gi)) return nullptr;
    return gi.hwndFocus;
}

// 取目标窗口里第一个编辑类子窗口（经典 Edit / RichEdit 都算）。
static HWND FindEditChild(HWND root)
{
    struct Ctx { HWND found; } ctx = { nullptr };
    EnumChildWindows(root, [](HWND child, LPARAM lp) -> BOOL {
        Ctx* c = (Ctx*)lp;
        std::wstring cls = ClassOf(child);
        for (auto& ch : cls) ch = (wchar_t)towlower(ch);
        if (cls.find(L"edit") != std::wstring::npos) {
            c->found = child;
            return FALSE;
        }
        return TRUE;
    }, (LPARAM)&ctx);
    return ctx.found;
}

// EM_GETSEL：返回光标/选区起点，用来判断点击是否把插入点移到了预期位置。
static long EditSel(HWND edit)
{
    if (edit == nullptr) return -1;
    DWORD r = (DWORD)SendMessageW(edit, EM_GETSEL, 0, 0);
    return (long)LOWORD(r);
}

static long EditLen(HWND edit)
{
    if (edit == nullptr) return -1;
    return (long)SendMessageW(edit, WM_GETTEXT, 0, 0);
}

static bool IsDescendantOf(HWND hwnd, HWND root)
{
    HWND cur = hwnd;
    for (int i = 0; i < 64 && cur != nullptr; ++i) {
        if (cur == root) return true;
        cur = GetParent(cur);
    }
    return false;
}

// 把目标提到前台，失败时用 AttachThreadInput 再试一次。
static bool BringToFront(HWND hwnd)
{
    if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
    if (GetForegroundWindow() == hwnd) return true;
    if (SetForegroundWindow(hwnd)) return GetForegroundWindow() == hwnd;
    DWORD fgPid = 0;
    HWND fg = GetForegroundWindow();
    DWORD fgTid = fg != nullptr ? GetWindowThreadProcessId(fg, &fgPid) : 0;
    DWORD selfTid = GetCurrentThreadId();
    bool attached = fgTid != 0 && fgTid != selfTid && AttachThreadInput(selfTid, fgTid, TRUE) != FALSE;
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    SetActiveWindow(hwnd);
    if (attached) AttachThreadInput(selfTid, fgTid, FALSE);
    return GetForegroundWindow() == hwnd;
}

static void PrintWindowLine(HWND hwnd, int index)
{
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    RECT r = {};
    GetWindowRect(hwnd, &r);
    DWORD rid = WindowIntegrity(hwnd);
    Emit("win[%d] hwnd=0x%08llX pid=%lu il=%s(%s) rect=%ld,%ld,%ld,%ld(%ldx%ld) class=%s title=%s\n",
        index, (unsigned long long)(ULONG_PTR)hwnd, (unsigned long)pid,
        IntegrityName(rid), rid == (DWORD)-1 ? "?" : "",
        (long)r.left, (long)r.top, (long)r.right, (long)r.bottom,
        (long)(r.right - r.left), (long)(r.bottom - r.top),
        Utf8(ClassOf(hwnd)).c_str(), Utf8(Title(hwnd)).c_str());
}

static void ListWindows(const std::wstring& filterClass, const std::wstring& filterTitle, DWORD filterPid)
{
    struct Ctx {
        int index;
        const std::wstring* cls;
        const std::wstring* title;
        DWORD pid;
    } ctx = { 0, &filterClass, &filterTitle, filterPid };
    EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
        Ctx* c = (Ctx*)lp;
        if (!IsWindowVisible(hwnd)) return TRUE;
        if (!c->cls->empty() && !ClassContains(hwnd, *c->cls)) return TRUE;
        if (!c->title->empty() && !TitleContains(hwnd, *c->title)) return TRUE;
        if (c->pid != 0) {
            DWORD pid = 0;
            GetWindowThreadProcessId(hwnd, &pid);
            if (pid != c->pid) return TRUE;
        }
        PrintWindowLine(hwnd, c->index++);
        return TRUE;
    }, (LPARAM)&ctx);
    Emit("list_total=%d\n", ctx.index);
}

// ---- 注入 ----

struct Injector
{
    HSYNTHETICPOINTERDEVICE pen = nullptr;
    HSYNTHETICPOINTERDEVICE touch = nullptr;
    // 设备在进程内只建一次：连续快速重建会失败（同一 digitizer 句柄抢占）。
    bool Open(POINTER_INPUT_TYPE type)
    {
        if ((type == PT_PEN && pen != nullptr) || (type == PT_TOUCH && touch != nullptr)) return true;
        SetLastError(0);
        HSYNTHETICPOINTERDEVICE h = CreateSyntheticPointerDevice(type, 1, POINTER_FEEDBACK_NONE);
        Emit("create_device type=%s ok=%d err=%lu\n",
            type == PT_PEN ? "pen" : "touch", h != nullptr ? 1 : 0, GetLastError());
        if (h == nullptr) return false;
        if (type == PT_PEN) pen = h; else touch = h;
        return true;
    }
    void Close()
    {
        if (pen != nullptr) { DestroySyntheticPointerDevice(pen); pen = nullptr; }
        if (touch != nullptr) { DestroySyntheticPointerDevice(touch); touch = nullptr; }
    }
};

static bool InjectEvent(Injector& inj, POINTER_INPUT_TYPE type, int x, int y,
    POINTER_FLAGS flags, UINT32 pressure, int seq, const char* tag)
{
    POINTER_TYPE_INFO ti;
    ZeroMemory(&ti, sizeof(ti));
    ti.type = type;
    POINTER_INFO& pi = ti.pointerInfo;
    pi.pointerType = type;
    pi.pointerId = 1;
    pi.pointerFlags = flags;
    pi.ptPixelLocation.x = x;
    pi.ptPixelLocation.y = y;
    pi.ptPixelLocationRaw.x = x;
    pi.ptPixelLocationRaw.y = y;
    pi.historyCount = 1;
    pi.ButtonChangeType = POINTER_CHANGE_NONE;
    if (type == PT_PEN) {
        ti.penInfo.penMask = PEN_MASK_PRESSURE | PEN_MASK_ROTATION | PEN_MASK_TILT_X | PEN_MASK_TILT_Y;
        ti.penInfo.pressure = pressure;
    } else {
        ti.touchInfo.touchMask = TOUCH_MASK_CONTACTAREA | TOUCH_MASK_PRESSURE | TOUCH_MASK_ORIENTATION;
        ti.touchInfo.pressure = pressure;
        ti.touchInfo.rcContact.left = x - 2;
        ti.touchInfo.rcContact.top = y - 2;
        ti.touchInfo.rcContact.right = x + 2;
        ti.touchInfo.rcContact.bottom = y + 2;
        ti.touchInfo.rcContactRaw = ti.touchInfo.rcContact;
    }
    HSYNTHETICPOINTERDEVICE dev = type == PT_PEN ? inj.pen : inj.touch;
    SetLastError(0);
    BOOL ok = InjectSyntheticPointerInput(dev, &ti, 1);
    DWORD err = GetLastError();
    Emit("inject seq=%d tag=%s kind=%s flags=0x%08X pt=%d,%d pressure=%lu ok=%d err=%lu\n",
        seq, tag, type == PT_PEN ? "pen" : "touch", (unsigned)flags, x, y,
        (unsigned long)pressure, ok != FALSE ? 1 : 0, (unsigned long)err);
    return ok != FALSE;
}

// 一次点击 = 悬停 → 按下（进接触）→ 保持 → 抬起。序列取自真实 digitizer 的形态。
// preMs 是悬停到按下的间隔；关掉悬停用来分辨「同帧合并」导致的丢事件。
static bool Tap(Injector& inj, POINTER_INPUT_TYPE type, int x, int y, int holdMs, int preMs, bool hover, int* seq)
{
    const POINTER_FLAGS fHover = (POINTER_FLAGS)(POINTER_FLAG_INRANGE | POINTER_FLAG_UPDATE);
    const POINTER_FLAGS fDown = (POINTER_FLAGS)(POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT |
        POINTER_FLAG_DOWN | POINTER_FLAG_PRIMARY);
    const POINTER_FLAGS fUp = (POINTER_FLAGS)(POINTER_FLAG_UP);
    bool ok = true;
    if (hover) {
        ok = InjectEvent(inj, type, x, y, fHover, 0, (*seq)++, "hover");
        if (preMs > 0) Sleep(preMs);
    }
    ok = InjectEvent(inj, type, x, y, fDown, 32000, (*seq)++, "down") && ok;
    Sleep(holdMs > 0 ? holdMs : 40);
    ok = InjectEvent(inj, type, x, y, fUp, 0, (*seq)++, "up") && ok;
    Sleep(10);
    return ok;
}

// ---- 自建窗口模式 ----

static LRESULT CALLBACK SelfProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg) {
    case WM_POINTERDOWN:
    case WM_POINTERUP:
    case WM_POINTERUPDATE:
    case WM_POINTERENTER:
    case WM_POINTERLEAVE:
    {
        UINT32 pid = GET_POINTERID_WPARAM(wp);
        POINTER_INFO pi = {};
        if (GetPointerInfo(pid, &pi)) {
            RECT r = {};
            GetWindowRect(hwnd, &r);
            Emit("self_msg msg=0x%04X pointerId=%u type=%lu flags=0x%08X pt=%ld,%ld win_origin=%ld,%ld\n",
                msg, (unsigned)pid, (unsigned long)pi.pointerType, (unsigned)pi.pointerFlags,
                (long)pi.ptPixelLocation.x, (long)pi.ptPixelLocation.y, (long)r.left, (long)r.top);
        } else {
            Emit("self_msg msg=0x%04X pointerId=%u get_info_failed=1\n", msg, (unsigned)pid);
        }
        return 0;
    }
    case WM_LBUTTONDOWN:
    case WM_LBUTTONUP:
        Emit("self_msg msg=0x%04X(mouse) x=%ld y=%ld\n", msg,
            (long)(long)GET_X_LPARAM(lp), (long)GET_Y_LPARAM(lp));
        return 0;
    case WM_TOUCH:
        Emit("self_msg msg=0x%04X WM_TOUCH contacts=%u\n", msg, (unsigned)LOWORD(wp));
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static int RunSelf(int seconds, bool doPen, bool doTouch)
{
    WNDCLASSEXW wc = { sizeof(WNDCLASSEXW) };
    wc.lpfnWndProc = SelfProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"PointerProbeSelfWindow";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)GetStockObject(GRAY_BRUSH);
    if (RegisterClassExW(&wc) == 0) { Emit("self register_class_failed err=%lu\n", GetLastError()); return 3; }
    HWND hwnd = CreateWindowExW(WS_EX_TOPMOST, L"PointerProbeSelfWindow", L"pointer_probe self",
        WS_POPUP | WS_VISIBLE, 120, 120, 320, 240, nullptr, nullptr, wc.hInstance, nullptr);
    if (hwnd == nullptr) { Emit("self create_window_failed err=%lu\n", GetLastError()); return 3; }
    ShowWindow(hwnd, SW_SHOW);
    BringToFront(hwnd);
    UpdateWindow(hwnd);
    RECT r = {};
    GetWindowRect(hwnd, &r);
    int cx = (r.left + r.right) / 2;
    int cy = (r.top + r.bottom) / 2;
    Emit("self hwnd=0x%08llX rect=%ld,%ld,%ld,%ld center=%d,%d foreground=%d\n",
        (unsigned long long)(ULONG_PTR)hwnd, (long)r.left, (long)r.top, (long)r.right, (long)r.bottom,
        cx, cy, GetForegroundWindow() == hwnd ? 1 : 0);

    Injector inj;
    int seq = 0;
    // 定时器里注入，此时消息循环已在跑，注入的输入能被自己收到。
    UINT_PTR timer = SetTimer(hwnd, 1, 400, nullptr);
    DWORD start = GetTickCount();
    MSG msg;
    bool injected = false;
    while (GetTickCount() - start < (DWORD)(seconds > 0 ? seconds : 4) * 1000) {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_TIMER && msg.wParam == 1 && !injected) {
                injected = true;
                KillTimer(hwnd, timer);
                HWND under = WindowFromPoint(POINT{ cx, cy });
                Emit("self_hittest under=0x%08llX self=%d\n",
                    (unsigned long long)(ULONG_PTR)under, IsDescendantOf(under, hwnd) ? 1 : 0);
                if (doPen && inj.Open(PT_PEN)) Tap(inj, PT_PEN, cx, cy, 40, 10, true, &seq);
                Sleep(200);
                if (doTouch && inj.Open(PT_TOUCH)) Tap(inj, PT_TOUCH, cx, cy, 40, 10, true, &seq);
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        Sleep(10);
    }
    inj.Close();
    DestroyWindow(hwnd);
    Emit("self_done injections=%d\n", seq);
    return 0;
}

// ---- UIA 对照臂 ----

struct Uia
{
    IUIAutomation* root = nullptr;
    bool Init()
    {
        HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) { Emit("uia com_init hr=0x%08lX\n", (unsigned long)hr); return false; }
        hr = CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_IUIAutomation, (void**)&root);
        if (FAILED(hr)) { Emit("uia create hr=0x%08lX\n", (unsigned long)hr); return false; }
        return true;
    }
    void Done() { if (root != nullptr) { root->Release(); root = nullptr; } }
    void Describe(IUIAutomationElement* el, const char* tag)
    {
        if (el == nullptr) { Emit("%s el=null\n", tag); return; }
        BSTR name = nullptr, cls = nullptr, aid = nullptr;
        CONTROLTYPEID type = 0;
        el->get_CurrentName(&name);
        el->get_CurrentClassName(&cls);
        el->get_CurrentAutomationId(&aid);
        el->get_CurrentControlType(&type);
        RECT r = {};
        el->get_CurrentBoundingRectangle(&r);
        BOOL focused = FALSE;
        el->get_CurrentHasKeyboardFocus(&focused);
        Emit("%s name=%s class=%s automationId=%s controlType=%lu rect=%ld,%ld,%ld,%ld focused=%d\n",
            tag,
            name != nullptr ? Utf8(name).c_str() : "", cls != nullptr ? Utf8(cls).c_str() : "",
            aid != nullptr ? Utf8(aid).c_str() : "", (unsigned long)type,
            (long)r.left, (long)r.top, (long)r.right, (long)r.bottom, focused ? 1 : 0);
        if (name != nullptr) SysFreeString(name);
        if (cls != nullptr) SysFreeString(cls);
        if (aid != nullptr) SysFreeString(aid);
    }
    // 按 InvokePattern → LegacyIAccessible 默认动作的顺序触发一次语义动作。
    bool Trigger(IUIAutomationElement* el, const char* src)
    {
        IUnknown* pat = nullptr;
        HRESULT hr = el->GetCurrentPattern(UIA_InvokePatternId, &pat);
        if (SUCCEEDED(hr) && pat != nullptr) {
            IUIAutomationInvokePattern* inv = nullptr;
            if (SUCCEEDED(pat->QueryInterface(IID_IUIAutomationInvokePattern, (void**)&inv)) && inv != nullptr) {
                hr = inv->Invoke();
                Emit("uia invoke src=%s pattern=InvokePattern hr=0x%08lX\n", src, (unsigned long)hr);
                inv->Release();
                pat->Release();
                return SUCCEEDED(hr);
            }
            pat->Release();
        }
        IUnknown* legacy = nullptr;
        hr = el->GetCurrentPattern(UIA_LegacyIAccessiblePatternId, &legacy);
        if (SUCCEEDED(hr) && legacy != nullptr) {
            IUIAutomationLegacyIAccessiblePattern* lp = nullptr;
            if (SUCCEEDED(legacy->QueryInterface(IID_IUIAutomationLegacyIAccessiblePattern, (void**)&lp)) && lp != nullptr) {
                hr = lp->DoDefaultAction();
                Emit("uia invoke src=%s pattern=LegacyDefaultAction hr=0x%08lX\n", src, (unsigned long)hr);
                lp->Release();
                legacy->Release();
                return SUCCEEDED(hr);
            }
            legacy->Release();
        }
        Emit("uia invoke src=%s pattern=none\n", src);
        return false;
    }
    // 在指定屏幕点上做一次语义触发：先 ElementFromPoint，拿不到可触发元素时退化为子树搜索。
    // 几何下沉：每层选「包含该点且面积最小」的子元素，一直走到叶子。
    // Chromium/Electron 的 ElementFromPoint 只肯给最大的容器，小控件只能这样落到。
    IUIAutomationElement* HitTest(IUIAutomationElement* doc, POINT pt, int* depthOut)
    {
        IUIAutomationElement* cur = doc;
        doc->AddRef();
        int depth = 0;
        while (depth < 24) {
            IUIAutomationCondition* cond = nullptr;
            IUIAutomationElementArray* kids = nullptr;
            if (FAILED(root->CreateTrueCondition(&cond)) || cond == nullptr) break;
            HRESULT hr = cur->FindAll(TreeScope_Children, cond, &kids);
            cond->Release();
            if (FAILED(hr) || kids == nullptr) break;
            int n = 0;
            kids->get_Length(&n);
            IUIAutomationElement* best = nullptr;
            long long bestArea = 0;
            for (int i = 0; i < n; ++i) {
                IUIAutomationElement* kid = nullptr;
                if (FAILED(kids->GetElement(i, &kid)) || kid == nullptr) continue;
                RECT r = {};
                kid->get_CurrentBoundingRectangle(&r);
                long long area = (long long)(r.right - r.left) * (long long)(r.bottom - r.top);
                if (r.right <= r.left || r.bottom <= r.top || !PtInRect(&r, pt)) { kid->Release(); continue; }
                if (best == nullptr || area < bestArea) {
                    if (best != nullptr) best->Release();
                    best = kid;
                    bestArea = area;
                } else {
                    kid->Release();
                }
            }
            kids->Release();
            if (best == nullptr) break;
            cur->Release();
            cur = best;
            ++depth;
        }
        if (depthOut != nullptr) *depthOut = depth;
        return cur;
    }
    // 从命中元素起逐级上溯试语义动作：控件本体常是容器，动作挂在最近的按钮级祖先上。
    // 遇到窗口、文档这类根级元素就停，避免把「激活窗口」当成触发成功。
    bool TriggerWithAncestors(IUIAutomationElement* el, const char* src)
    {
        if (el == nullptr) return false;
        IUIAutomationTreeWalker* walker = nullptr;
        root->get_ControlViewWalker(&walker);
        IUIAutomationElement* node = el;
        node->AddRef();
        bool done = false;
        for (int up = 0; up <= 4; ++up) {
            CONTROLTYPEID type = 0;
            node->get_CurrentControlType(&type);
            if (up > 0 && (type == UIA_WindowControlTypeId || type == UIA_DocumentControlTypeId)) break;
            Describe(node, up == 0 ? "uia_hit" : "uia_hit_parent");
            if (Trigger(node, src)) { done = true; break; }
            if (walker == nullptr) break;
            IUIAutomationElement* parent = nullptr;
            if (FAILED(walker->GetParentElement(node, &parent)) || parent == nullptr) break;
            node->Release();
            node = parent;
        }
        node->Release();
        if (walker != nullptr) walker->Release();
        return done;
    }
    bool InvokeAtPoint(HWND target, int x, int y)
    {
        POINT pt = { x, y };
        // 无障碍树是首次查询之后才异步建起来的，冷树只能给到容器级，所以要重试。
        for (int attempt = 0; attempt < 5; ++attempt) {
            IUIAutomationElement* el = nullptr;
            HRESULT hr = root->ElementFromPoint(pt, &el);
            if (SUCCEEDED(hr) && el != nullptr) {
                bool ok = TriggerWithAncestors(el, attempt == 0 ? "point" : "point_retry");
                el->Release();
                if (ok) return true;
            } else {
                Emit("uia element_from_point hr=0x%08lX\n", (unsigned long)hr);
            }
            Sleep(300);
        }
        // 仍拿不到时按几何下沉在窗口子树里找最深的候选。
        IUIAutomationElement* doc = nullptr;
        HRESULT hr = root->ElementFromHandle(target, &doc);
        if (FAILED(hr) || doc == nullptr) { Emit("uia element_from_handle hr=0x%08lX\n", (unsigned long)hr); return false; }
        int depth = 0;
        IUIAutomationElement* leaf = HitTest(doc, pt, &depth);
        doc->Release();
        bool ok = TriggerWithAncestors(leaf, "hit_test");
        if (leaf != nullptr) leaf->Release();
        Emit("uia fallback hit_test depth=%d ok=%d\n", depth, ok ? 1 : 0);
        return ok;
    }
    // 读一次目标的焦点元素，供与注入后的状态比对。
    void DumpFocus(HWND target, const char* tag)
    {
        IUIAutomationElement* el = nullptr;
        HRESULT hr = root->GetFocusedElement(&el);
        if (FAILED(hr) || el == nullptr) { Emit("%s focus=none hr=0x%08lX\n", tag, (unsigned long)hr); return; }
        DWORD targetPid = 0;
        GetWindowThreadProcessId(target, &targetPid);
        int elPid = 0;
        if (SUCCEEDED(el->get_CurrentProcessId(&elPid))) Emit("%s focus_pid=%d target_pid=%lu\n", tag, elPid, (unsigned long)targetPid);
        Describe(el, tag);
        el->Release();
    }
};

// ---- 参数 ----

struct Options
{
    bool list = false, self = false, uia = false, force = false;
    std::wstring cls, title, out;
    HWND hwnd = nullptr;
    bool hasAt = false; POINT at = { 0, 0 };
    bool hasClient = false; POINT clientPt = { 0, 0 };
    DWORD pid = 0;
    bool hasEditRel = false; float editFx = 0.9f, editFy = 0.5f;
    std::string setText;
    bool pen = true, touch = true;
    int repeat = 1, holdMs = 40, gapMs = 120, seconds = 4, preMs = 10;
    bool hover = true;
    bool wantTitle = true, wantFocus = true, wantSel = true;
    std::wstring wmchar;
};

static bool ParseIntPair(const wchar_t* s, POINT* out)
{
    int a = 0, b = 0;
    if (swscanf_s(s, L"%d,%d", &a, &b) != 2) return false;
    out->x = a; out->y = b;
    return true;
}

static void Usage()
{
    Emit("usage:\n"
        "  pointer_probe.exe --list [--class <substr>] [--title <substr>]\n"
        "  pointer_probe.exe --self [--seconds N] [--pen 0|1] [--touch 0|1]\n"
        "  pointer_probe.exe (--hwnd 0x.. | --class <substr> | --title <substr> | --pid N)\n"
        "                   [--client x,y | --at x,y | --edit-rel fx,fy] [--set-text <ascii>]\n"
        "                   [--pen 0|1] [--touch 0|1] [--repeat N] [--hold ms] [--gap ms]\n"
        "                   [--wmchar <text>] [--no-title] [--no-focus] [--no-sel] [--force] [--out <path>]\n"
        "  pointer_probe.exe (目标同上) --uia [--client x,y | --at x,y]\n");
}

int main(int argc, char** argv)
{
    SetConsoleOutputCP(CP_UTF8);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    Options o;
    std::vector<std::string> args;
    int wargc = 0;
    wchar_t** wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    for (int i = 1; i < wargc; ++i) args.push_back(Utf8(wargv[i]));
    if (wargv != nullptr) LocalFree(wargv);

    for (size_t i = 0; i < args.size(); ++i) {
        std::string a = args[i];
        auto next = [&](void) -> std::string { return (i + 1 < args.size()) ? args[++i] : std::string(); };
        if (a == "--list") o.list = true;
        else if (a == "--self") o.self = true;
        else if (a == "--uia") o.uia = true;
        else if (a == "--force") o.force = true;
        else if (a == "--no-title") o.wantTitle = false;
        else if (a == "--no-focus") o.wantFocus = false;
        else if (a == "--no-sel") o.wantSel = false;
        else if (a == "--pen") o.pen = next() != "0";
        else if (a == "--touch") o.touch = next() != "0";
        else if (a == "--repeat") o.repeat = atoi(next().c_str());
        else if (a == "--hold") o.holdMs = atoi(next().c_str());
        else if (a == "--gap") o.gapMs = atoi(next().c_str());
        else if (a == "--pre") o.preMs = atoi(next().c_str());
        else if (a == "--no-hover") o.hover = false;
        else if (a == "--seconds") o.seconds = atoi(next().c_str());
        else if (a == "--class") { std::string s = next(); o.cls.assign(s.begin(), s.end()); }
        else if (a == "--title") { std::string s = next(); o.title.assign(s.begin(), s.end()); }
        else if (a == "--out") { std::string s = next(); o.out.assign(s.begin(), s.end()); }
        else if (a == "--wmchar") { std::string s = next(); o.wmchar.assign(s.begin(), s.end()); }
        else if (a == "--pid") o.pid = (DWORD)strtoul(next().c_str(), nullptr, 0);
        else if (a == "--set-text") o.setText = next();
        else if (a == "--edit-rel") {
            std::string s2 = next();
            float fx = 0.9f, fy = 0.5f;
            if (sscanf_s(s2.c_str(), "%f,%f", &fx, &fy) == 2) { o.hasEditRel = true; o.editFx = fx; o.editFy = fy; }
        }
        else if (a == "--hwnd") o.hwnd = (HWND)(ULONG_PTR)strtoull(next().c_str(), nullptr, 0);
        else if (a == "--at") { std::string s = next(); std::wstring ws(s.begin(), s.end()); o.hasAt = ParseIntPair(ws.c_str(), &o.at); }
        else if (a == "--client") { std::string s = next(); std::wstring ws(s.begin(), s.end()); o.hasClient = ParseIntPair(ws.c_str(), &o.clientPt); }
        else { Emit("unknown_arg=%s\n", a.c_str()); Usage(); return 1; }
    }

    if (!o.out.empty()) g_log = _wfopen(o.out.c_str(), L"wb");

    // 环境自述：会话、桌面、完整性、显示器与数字化仪能力，全部现场测量。
    {
        DWORD pid = GetCurrentProcessId();
        HANDLE hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        DWORD rid = hp != nullptr ? ProcessIntegrity(hp) : (DWORD)-1;
        if (hp != nullptr) CloseHandle(hp);
        HWINSTA st = GetProcessWindowStation();
        HDESK dk = GetThreadDesktop(GetCurrentThreadId());
        wchar_t sname[256] = L"?"; DWORD need = 0;
        if (st != nullptr) GetUserObjectInformationW(st, UOI_NAME, sname, sizeof(sname) - 2, &need);
        wchar_t dname[256] = L"?"; need = 0;
        if (dk != nullptr) GetUserObjectInformationW(dk, UOI_NAME, dname, sizeof(dname) - 2, &need);
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        DWORD sid = 0;
        ProcessIdToSessionId(pid, &sid);
        Emit("env pid=%lu il=%s(%lu) winsta=%s desktop=%s session=%lu\n",
            (unsigned long)pid, IntegrityName(rid), (unsigned long)rid,
            Utf8(sname).c_str(), Utf8(dname).c_str(), (unsigned long)sid);
        Emit("env virtual_screen=%d,%d %dx%d monitors=%d digitizer=0x%lX maxtouch=%ld primary=%ldx%ld\n",
            vx, vy, vw, vh, (int)GetSystemMetrics(SM_CMONITORS),
            (unsigned long)GetSystemMetrics(SM_DIGITIZER),
            (long)GetSystemMetrics(SM_MAXIMUMTOUCHES),
            (long)GetSystemMetrics(SM_CXSCREEN), (long)GetSystemMetrics(SM_CYSCREEN));
        Emit("env dpi_aware=%d\n", GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()));
    }

    if (o.list) { ListWindows(o.cls, o.title, o.pid); return 0; }
    if (o.self) return RunSelf(o.seconds, o.pen, o.touch);

    // 定位目标
    HWND target = o.hwnd;
    if (target == nullptr || !IsWindow(target)) {
        struct Ctx { const std::wstring* cls; const std::wstring* title; DWORD pid; HWND found; } ctx = { &o.cls, &o.title, o.pid, nullptr };
        EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
            Ctx* c = (Ctx*)lp;
            if (!IsWindowVisible(hwnd)) return TRUE;
            if (!c->cls->empty() && !ClassContains(hwnd, *c->cls)) return TRUE;
            if (!c->title->empty() && !TitleContains(hwnd, *c->title)) return TRUE;
            if (c->pid != 0) {
                DWORD pid = 0;
                GetWindowThreadProcessId(hwnd, &pid);
                if (pid != c->pid) return TRUE;
            }
            c->found = hwnd;
            return FALSE;
        }, (LPARAM)&ctx);
        target = ctx.found;
    }
    if (target == nullptr || !IsWindow(target)) { Emit("target_not_found\n"); return 2; }

    PrintWindowLine(target, 0);

    // 解析注入点
    RECT cr = {};
    POINT origin = { 0, 0 };
    GetClientRect(target, &cr);
    ClientToScreen(target, &origin);
    POINT pt = { 0, 0 };
    if (o.hasEditRel) {
        HWND e = FindEditChild(target);
        RECT er = {};
        if (e == nullptr || !GetWindowRect(e, &er)) {
            Emit("abort=edit_child_not_found\n");
            if (g_log != nullptr) fclose(g_log);
            return 6;
        }
        pt.x = er.left + (LONG)((er.right - er.left) * o.editFx);
        pt.y = er.top + (LONG)((er.bottom - er.top) * o.editFy);
        Emit("edit_child hwnd=0x%08llX rect=%ld,%ld,%ld,%ld\n",
            (unsigned long long)(ULONG_PTR)e, (long)er.left, (long)er.top, (long)er.right, (long)er.bottom);
    } else if (o.hasAt) {
        pt = o.at;
    } else if (o.hasClient) {
        pt.x = origin.x + o.clientPt.x;
        pt.y = origin.y + o.clientPt.y;
    } else {
        pt.x = origin.x + (cr.right - cr.left) / 2;
        pt.y = origin.y + (cr.bottom - cr.top) / 2;
    }
    Emit("point screen=%ld,%ld client_origin=%ld,%ld client_size=%ldx%ld\n",
        (long)pt.x, (long)pt.y, (long)origin.x, (long)origin.y,
        (long)(cr.right - cr.left), (long)(cr.bottom - cr.top));

    // fg_before 记录「动手之前」目标是否前台，foreground 记录本进程是否把它提到前台。
    bool fgWas = (GetForegroundWindow() == target);
    bool fg = fgWas;
    if (o.wantFocus) {
        fg = BringToFront(target);
        Sleep(150);
    }
    HWND under = WindowFromPoint(pt);
    bool onTarget = IsDescendantOf(under, target);
    Emit("fg_before=%d foreground=%d under=0x%08llX under_class=%s on_target=%d\n",
        fgWas ? 1 : 0, fg ? 1 : 0, (unsigned long long)(ULONG_PTR)under,
        Utf8(ClassOf(under)).c_str(), onTarget ? 1 : 0);
    if (!onTarget && !o.force) {
        Emit("abort=point_not_on_target\n");
        if (g_log != nullptr) fclose(g_log);
        return 4;
    }

    // 注入前状态
    std::wstring titleBefore, titleAfter;
    HWND focusBefore = nullptr, focusAfter = nullptr;
    HWND edit = FindEditChild(target);
    long selBefore = -1, selAfter = -1;
    if (!o.setText.empty() && edit != nullptr) {
        std::wstring w(o.setText.begin(), o.setText.end());
        SendMessageW(edit, WM_SETTEXT, 0, (LPARAM)w.c_str());
        Sleep(80);
        Emit("set_text len=%ld\n", EditLen(edit));
    }
    if (o.wantTitle) titleBefore = Title(target);
    if (o.wantFocus) focusBefore = ThreadFocus(target);
    if (o.wantSel) selBefore = EditSel(edit);
    Emit("before title=%s focus=0x%08llX edit=0x%08llX sel=%ld\n",
        Utf8(titleBefore).c_str(), (unsigned long long)(ULONG_PTR)focusBefore,
        (unsigned long long)(ULONG_PTR)edit, selBefore);

    if (o.uia) {
        Uia uia;
        bool ok = false;
        if (uia.Init()) {
            uia.DumpFocus(target, "uia_focus_before");
            ok = uia.InvokeAtPoint(target, pt.x, pt.y);
            Sleep(300);
            uia.DumpFocus(target, "uia_focus_after");
            uia.Done();
        }
        if (o.wantTitle) {
            Sleep(150);
            Emit("after title=%s\n", Utf8(Title(target)).c_str());
        }
        Emit("uia_result=%d\n", ok ? 1 : 0);
        if (g_log != nullptr) fclose(g_log);
        return ok ? 0 : 5;
    }

    Injector inj;
    int seq = 0;
    if (o.pen) {
        if (inj.Open(PT_PEN)) {
            for (int i = 0; i < (o.repeat > 0 ? o.repeat : 1); ++i) {
                Tap(inj, PT_PEN, pt.x, pt.y, o.holdMs, o.preMs, o.hover, &seq);
                Sleep(o.gapMs);
            }
        } else {
            Emit("pen_device_unavailable\n");
        }
    }
    if (o.touch) {
        if (inj.Open(PT_TOUCH)) {
            for (int i = 0; i < (o.repeat > 0 ? o.repeat : 1); ++i) {
                Tap(inj, PT_TOUCH, pt.x, pt.y, o.holdMs, o.preMs, o.hover, &seq);
                Sleep(o.gapMs);
            }
        } else {
            Emit("touch_device_unavailable\n");
        }
    }
    inj.Close();
    Sleep(300);

    if (o.wantTitle) titleAfter = Title(target);
    if (o.wantFocus) focusAfter = ThreadFocus(target);
    if (o.wantSel) selAfter = EditSel(edit);
    Emit("after title=%s focus=0x%08llX edit=0x%08llX sel=%ld injections=%d\n",
        Utf8(titleAfter).c_str(), (unsigned long long)(ULONG_PTR)focusAfter,
        (unsigned long long)(ULONG_PTR)edit, selAfter, seq);
    Emit("judge title_changed=%d focus_changed=%d sel_delta=%ld\n",
        titleBefore != titleAfter ? 1 : 0,
        focusBefore != focusAfter ? 1 : 0,
        selBefore >= 0 && selAfter >= 0 ? selAfter - selBefore : -1);

    // 顺带测「消息档」：把字符消息直接投给目标窗口，看它是否接受。
    if (!o.wmchar.empty()) {
        HWND to = edit != nullptr ? edit : target;
        std::wstring w(o.wmchar.begin(), o.wmchar.end());
        long lenBefore = EditLen(edit);
        for (wchar_t ch : w) {
            SendMessageW(to, WM_CHAR, (WPARAM)ch, 1);
            Sleep(15);
        }
        Sleep(200);
        long lenAfter = EditLen(edit);
        Emit("wmchar target=0x%08llX len_before=%ld len_after=%ld accepted=%d\n",
            (unsigned long long)(ULONG_PTR)to, lenBefore, lenAfter,
            (lenAfter > lenBefore) ? 1 : 0);
        if (o.wantTitle) Emit("wmchar_title=%s\n", Utf8(Title(target)).c_str());
    }

    if (g_log != nullptr) fclose(g_log);
    return 0;
}