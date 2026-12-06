// AMD AMF 直连编码后端。运行时随显卡驱动安装，没有 AMD 适配器时 Start 直接失败。
#pragma once
#include "encoder.h"

std::unique_ptr<IVideoEncoder> CreateAmfEncoder();
