package com.yifanzhang.pdfstudio;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 本地自定义 Capacitor 插件：OCR、文件 URI、保存到 Download 与更新安装。
        registerPlugin(PdfStudioNativePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
