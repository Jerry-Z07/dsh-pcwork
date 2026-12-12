// 剪贴板：观看端与独立桌面之间同步纯文本，格式固定 CF_UNICODETEXT。
// 由管道线程同步调用，不建窗口；WinForms 的 Clipboard 要求 STA 与消息泵，这里不用。
using System;
using System.Runtime.InteropServices;
using System.Threading;

internal static partial class HelperStub
{
    private const uint CF_UNICODETEXT = 13;
    private const uint GMEM_MOVEABLE = 0x0002;
    private const int MaxClipboardChars = 4096;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool OpenClipboard(IntPtr owner);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll")]
    private static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetClipboardData(uint format);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint format, IntPtr memory);

    [DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr memory);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalUnlock(IntPtr memory);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalFree(IntPtr memory);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern UIntPtr GlobalSize(IntPtr memory);

    /// <summary>读取剪贴板文本；没有文本格式时 hasText 为 false，超出上限时只回长度。</summary>
    private static bool TryClipboardRead(out string body)
    {
        body = null;
        string text;
        int length;
        if (!TryReadClipboard(out text, out length))
        {
            body = "\"error\":\"clipboard_busy\"";
            return false;
        }
        // 复制图片这类非文本内容不该把对端的文本清掉，交给调用方按 hasText 跳过。
        bool hasText = IsClipboardFormatAvailable(CF_UNICODETEXT);
        body = "\"seq\":" + GetClipboardSequenceNumber() + ",\"hasText\":" + (hasText ? "true" : "false") +
            ",\"length\":" + length +
            ",\"text\":\"" + (hasText && length <= MaxClipboardChars ? Json.Escape(text) : "") + "\"";
        return true;
    }

    // 粘贴的文本上限独立于观看端同步的 4K：长文本用粘贴比逐字 SendInput 快得多。
    private const int MaxPasteChars = 65536;

    /// <summary>
    /// 写剪贴板后按 Ctrl+V；restore=true 时把原文本写回。
    /// 原剪贴板不是文本或超过同步上限时不恢复，并在回包里说明。
    /// </summary>
    private static bool TryPaste(string line, out string body)
    {
        body = null;
        string text = Json.Str(line, "text") ?? "";
        if (text.Length == 0)
        {
            body = "\"error\":\"text_required\"";
            return false;
        }
        if (text.Length > MaxPasteChars)
        {
            body = "\"error\":\"too_large\"";
            return false;
        }
        bool restore = Json.Bool(line, "restore", false);
        string previous = "";
        int previousLength = 0;
        bool previousRead = restore
            && TryReadClipboard(out previous, out previousLength)
            && previousLength > 0
            && previous.Length > 0;
        if (!TryWriteClipboard(text))
        {
            body = "\"error\":\"clipboard_busy\"";
            return false;
        }
        bool ok = Chord(new int[] { 17 }, 86);
        bool restored = false;
        if (restore && previousRead)
        {
            Thread.Sleep(120);
            restored = TryWriteClipboard(previous);
        }
        if (!ok)
        {
            body = "\"error\":\"paste_failed\"";
            return false;
        }
        body = "\"chars\":" + text.Length
            + ",\"restored\":" + (restored ? "true" : "false")
            + ",\"restoreSkipped\":" + (restore && !previousRead ? "true" : "false")
            + ",\"restoreFailed\":" + (restore && previousRead && !restored ? "true" : "false");
        return true;
    }

    private static bool TryClipboardWrite(string text, out string body)
    {
        body = null;
        if (text == null) text = "";
        if (text.Length > MaxClipboardChars)
        {
            body = "\"error\":\"too_large\"";
            return false;
        }
        if (!TryWriteClipboard(text))
        {
            body = "\"error\":\"clipboard_busy\"";
            return false;
        }
        body = "\"seq\":" + GetClipboardSequenceNumber();
        return true;
    }

    private static bool TryReadClipboard(out string text, out int length)
    {
        text = "";
        length = 0;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero))
            {
                Thread.Sleep(10);
                continue;
            }
            try
            {
                IntPtr handle = GetClipboardData(CF_UNICODETEXT);
                if (handle == IntPtr.Zero) return true;
                // 超长内容不读进内存，只把长度回给调用方，由桥决定跳过。
                ulong bytes = GlobalSize(handle).ToUInt64();
                if (bytes > (ulong)(MaxClipboardChars + 1) * 2)
                {
                    length = (int)Math.Min(bytes / 2 - 1, int.MaxValue);
                    return true;
                }
                IntPtr pointer = GlobalLock(handle);
                if (pointer == IntPtr.Zero) return true;
                try { text = Marshal.PtrToStringUni(pointer) ?? ""; }
                finally { GlobalUnlock(handle); }
                length = text.Length;
                return true;
            }
            finally
            {
                CloseClipboard();
            }
        }
        return false;
    }

    private static bool TryWriteClipboard(string text)
    {
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero))
            {
                Thread.Sleep(10);
                continue;
            }
            IntPtr memory = IntPtr.Zero;
            try
            {
                if (!EmptyClipboard()) return false;
                if (text.Length == 0) return true;
                memory = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)((text.Length + 1) * 2));
                if (memory == IntPtr.Zero) return false;
                IntPtr pointer = GlobalLock(memory);
                if (pointer == IntPtr.Zero)
                {
                    GlobalFree(memory);
                    return false;
                }
                try
                {
                    char[] chars = text.ToCharArray();
                    Marshal.Copy(chars, 0, pointer, chars.Length);
                    Marshal.WriteInt16(pointer, chars.Length * 2, 0);
                }
                finally
                {
                    GlobalUnlock(memory);
                }
                if (SetClipboardData(CF_UNICODETEXT, memory) == IntPtr.Zero)
                {
                    GlobalFree(memory);
                    return false;
                }
                // 交出去之后系统拥有这块内存，不能再释放。
                memory = IntPtr.Zero;
                return true;
            }
            finally
            {
                if (memory != IntPtr.Zero) GlobalFree(memory);
                CloseClipboard();
            }
        }
        return false;
    }
}
