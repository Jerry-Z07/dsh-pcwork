// broker 的 JSON 读写辅助。协议是一行一条 JSON，字段都在顶层，所以只做扁平读取。
// 值若是字符串，返回反转义后的内容；数字与布尔按字面取。

using System;
using System.Globalization;
using System.Text;

internal static class Json
{
    public static string Str(string line, string key)
    {
        int start = Index(line, key);
        if (start < 0) return null;
        int i = start;
        if (i >= line.Length) return null;
        if (line[i] == '"')
        {
            StringBuilder sb = new StringBuilder();
            i++;
            while (i < line.Length)
            {
                char c = line[i];
                if (c == '\\' && i + 1 < line.Length)
                {
                    char next = line[i + 1];
                    if (next == 'n') sb.Append('\n');
                    else if (next == 'r') sb.Append('\r');
                    else if (next == 't') sb.Append('\t');
                    else if (next == 'b') sb.Append('\b');
                    else if (next == 'f') sb.Append('\f');
                    else if (next == 'u' && i + 5 < line.Length)
                    {
                        int code;
                        if (int.TryParse(line.Substring(i + 2, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                        {
                            sb.Append((char)code);
                            i += 6;
                            continue;
                        }
                        sb.Append(next);
                    }
                    else sb.Append(next);
                    i += 2;
                    continue;
                }
                if (c == '"') break;
                sb.Append(c);
                i++;
            }
            return sb.ToString();
        }
        int end = i;
        while (end < line.Length && line[end] != ',' && line[end] != '}' && line[end] != ']') end++;
        string raw = line.Substring(i, end - i).Trim();
        if (raw == "null" || raw.Length == 0) return null;
        return raw;
    }

    public static int Int(string line, string key, int fallback)
    {
        string text = Str(line, key);
        int value;
        if (text != null && int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)) return value;
        return fallback;
    }

    public static long Long(string line, string key, long fallback)
    {
        string text = Str(line, key);
        long value;
        if (text != null && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)) return value;
        return fallback;
    }

    public static bool Bool(string line, string key, bool fallback)
    {
        string text = Str(line, key);
        if (text == "true") return true;
        if (text == "false") return false;
        return fallback;
    }

    public static string Escape(string text)
    {
        if (text == null) return "";
        StringBuilder sb = new StringBuilder(text.Length + 8);
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    public static string If(bool condition, string whenTrue, string whenFalse)
    {
        return condition ? whenTrue : whenFalse;
    }

    /// <summary>找 "key": 之后第一个值的位置；找不到返回 -1。</summary>
    private static int Index(string line, string key)
    {
        string needle = "\"" + key + "\"";
        int at = 0;
        while (true)
        {
            int found = line.IndexOf(needle, at, StringComparison.Ordinal);
            if (found < 0) return -1;
            int i = found + needle.Length;
            while (i < line.Length && (line[i] == ' ' || line[i] == '\t')) i++;
            if (i < line.Length && line[i] == ':')
            {
                i++;
                while (i < line.Length && (line[i] == ' ' || line[i] == '\t')) i++;
                return i;
            }
            at = found + needle.Length;
        }
    }
}

/// <summary>回包拼装器：一条回复一个实例。</summary>
internal sealed class Out
{
    private readonly StringBuilder _sb = new StringBuilder(256);

    public Out(string id, bool ok)
    {
        _sb.Append('{');
        _sb.Append("\"id\":\"").Append(Json.Escape(id == null ? "" : id)).Append('"');
        _sb.Append(",\"ok\":").Append(ok ? "true" : "false");
    }

    public Out S(string key, string value)
    {
        if (value != null) _sb.Append(",\"").Append(key).Append("\":\"").Append(Json.Escape(value)).Append('"');
        return this;
    }

    public Out N(string key, long value)
    {
        _sb.Append(",\"").Append(key).Append("\":").Append(value.ToString(CultureInfo.InvariantCulture));
        return this;
    }

    public Out B(string key, bool value)
    {
        _sb.Append(",\"").Append(key).Append("\":").Append(value ? "true" : "false");
        return this;
    }

    public Out Raw(string key, string json)
    {
        if (json != null) _sb.Append(",\"").Append(key).Append("\":").Append(json);
        return this;
    }

    public string End()
    {
        return _sb.ToString() + "}";
    }
}