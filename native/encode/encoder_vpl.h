// Intel oneVPL 直连编码后端。编码表面由运行时分配，每帧在 GPU 内拷贝一次。
#pragma once
#include "encoder.h"

std::unique_ptr<IVideoEncoder> CreateVplEncoder();
