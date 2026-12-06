// 编码后端共用的日志与码流解析。日志输出目标由 stream_server 的 main 统一设置。
#pragma once
#include "encoder.h"
#include <cstdarg>
#include <cstdio>
#include <mutex>

inline FILE *g_log = nullptr;
inline std::mutex g_logLock;
inline std::atomic<bool> g_quiet{ false };

inline void Log(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    char line[1024];
    vsnprintf(line, sizeof(line), fmt, args);
    va_end(args);
    std::lock_guard<std::mutex> guard(g_logLock);
    if (!g_quiet) printf("%s\n", line);
    if (g_log) { fprintf(g_log, "%s\n", line); fflush(g_log); }
}

inline double QpcNowMs()
{
    static const double frequency = []
    {
        LARGE_INTEGER value = {};
        QueryPerformanceFrequency(&value);
        return value.QuadPart > 0 ? (double)value.QuadPart : 1.0;
    }();
    LARGE_INTEGER counter = {};
    QueryPerformanceCounter(&counter);
    return (double)counter.QuadPart * 1000.0 / frequency;
}

inline double NowMs()
{
    return QpcNowMs();
}

struct NalSpan
{
    size_t begin;
    size_t end;
    int type;
};

inline int NalTypeOf(Codec codec, BYTE header)
{
    return codec == Codec::Hevc ? (header >> 1) & 0x3F : header & 0x1F;
}

inline bool IsVcl(Codec codec, int type)
{
    return codec == Codec::Hevc ? type >= 0 && type <= 31 : type >= 1 && type <= 5;
}

inline bool IsKeyNal(Codec codec, int type)
{
    return codec == Codec::Hevc ? type >= 16 && type <= 21 : type == 5 || type == 7;
}

inline std::vector<NalSpan> SplitNals(const std::vector<BYTE> &buffer, Codec codec)
{
    std::vector<NalSpan> spans;
    size_t offset = 0;
    while (offset + 4 <= buffer.size())
    {
        if (buffer[offset] == 0 && buffer[offset + 1] == 0 && buffer[offset + 2] == 1)
        {
            size_t header = offset + 3;
            size_t next = header + 1;
            while (next + 3 <= buffer.size() &&
                   !(buffer[next] == 0 && buffer[next + 1] == 0 && buffer[next + 2] == 1))
                next++;
            if (next + 3 > buffer.size()) next = buffer.size();
            spans.push_back({ offset, next, NalTypeOf(codec, buffer[header]) });
            offset = next;
        }
        else
        {
            offset++;
        }
    }
    return spans;
}

// AV1 没有 Annex-B 起始码，关键帧只能靠 sequence header OBU 判断。
inline bool HasSequenceHeaderObu(const BYTE *data, uint32_t size)
{
    uint32_t offset = 0;
    while (offset < size)
    {
        BYTE header = data[offset++];
        if ((header & 0x80) != 0 || offset >= size) break;
        const int type = (header >> 3) & 0x0F;
        if (type == 1) return true;
        if ((header & 0x02) != 0) offset += 1;
        if ((header & 0x04) != 0) offset += 2;
        if (offset >= size) break;
        const BYTE extension = data[offset++];
        if ((extension & 0x80) != 0) offset += 1;
        if ((extension & 0x40) != 0) offset += 1;
        if (offset >= size) break;
        const int lengthBytes = 1 << (header & 0x03);
        if (offset + (uint32_t)lengthBytes > size) break;
        uint32_t length = 0;
        for (int i = 0; i < lengthBytes; i++) length |= (uint32_t)data[offset + i] << (8 * i);
        offset += (uint32_t)lengthBytes + length;
    }
    return false;
}
