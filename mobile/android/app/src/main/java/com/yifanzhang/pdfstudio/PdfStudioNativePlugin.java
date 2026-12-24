package com.yifanzhang.pdfstudio;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.view.Window;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * PDF Studio 的原生 Android 桥接：
 * - ACTION_VIEW 传入的 PDF（content:// / file://）读取
 * - 保存到公共 Download/PDFStudio/（Android 10+ 使用 MediaStore，无需存储权限）
 * - 系统分享（FileProvider）
 * - GitHub 更新检查的原生 HTTP（绕过 WebView CORS，返回最终重定向 URL）
 * - 下载 APK 并引导系统安装
 * - Google ML Kit Text Recognition (Chinese) 完全离线的中英文 OCR
 */
@CapacitorPlugin(
    name = "PdfStudioNative",
    permissions = {
        @Permission(alias = "legacyStorage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
    }
)
public class PdfStudioNativePlugin extends Plugin {

    private static final long MAX_URI_BYTES = 80L * 1024L * 1024L;
    private static final int MAX_TEXT_BYTES = 8 * 1024 * 1024;
    private static final String UA = "PDF-Studio-Android";
    private ExecutorService ioExecutor;
    private ExecutorService ocrExecutor;

    @Override
    public void load() {
        ioExecutor = Executors.newCachedThreadPool();
        ocrExecutor = Executors.newSingleThreadExecutor();
    }

    @Override
    protected void handleOnDestroy() {
        if (ioExecutor != null) ioExecutor.shutdownNow();
        if (ocrExecutor != null) ocrExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    // ---------------------------------------------------------------------
    // ACTION_VIEW 接收其他 App 传入的 PDF
    // ---------------------------------------------------------------------

    @PluginMethod
    public void getLaunchFile(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        Intent intent = activity.getIntent();
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) {
            call.resolve();
            return;
        }
        JSObject info = buildLaunchInfo(intent);
        if (info == null) call.resolve();
        else call.resolve(info);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        JSObject info = buildLaunchInfo(intent);
        if (info != null) {
            // 保留到 JS 监听器就绪，避免热启动时短暂漏掉事件。
            notifyListeners("fileOpened", info, true);
        }
    }

    private JSObject buildLaunchInfo(Intent intent) {
        Uri uri = intent.getData();
        if (uri == null) return null;
        String mime = intent.getType();
        try {
            String resolved = getContext().getContentResolver().getType(uri);
            if (resolved != null && !resolved.isEmpty()) mime = resolved;
        } catch (Exception ignored) {
            // 部分文件管理器不授予 MIME 查询权限；仍可尝试直接读取。
        }
        String name = queryDisplayName(uri);
        if (name == null || name.trim().isEmpty()) {
            name = uri.getLastPathSegment();
            if (name != null) {
                int slash = name.lastIndexOf('/');
                if (slash >= 0) name = name.substring(slash + 1);
            }
        }
        if (name == null || name.trim().isEmpty()) name = "document.pdf";
        if (mime == null && name.toLowerCase(Locale.ROOT).endsWith(".pdf")) mime = "application/pdf";
        if ("application/pdf".equals(mime) && !name.toLowerCase(Locale.ROOT).endsWith(".pdf")) name = name + ".pdf";
        JSObject out = new JSObject();
        out.put("uri", uri.toString());
        out.put("name", name);
        out.put("mime", mime == null ? "application/octet-stream" : mime);
        return out;
    }

    @PluginMethod
    public void readUri(PluginCall call) {
        final String uriString = call.getString("uri");
        if (uriString == null || uriString.trim().isEmpty()) {
            call.reject("缺少文件 URI");
            return;
        }
        ioExecutor.execute(() -> {
            try {
                Uri uri = Uri.parse(uriString);
                byte[] bytes = readAllBytes(uri, MAX_URI_BYTES);
                String name = queryDisplayName(uri);
                if (name == null || name.trim().isEmpty()) name = uri.getLastPathSegment();
                if (name == null || name.trim().isEmpty()) name = "document.pdf";
                String mime = null;
                try {
                    mime = getContext().getContentResolver().getType(uri);
                } catch (Exception ignored) {
                    // 使用扩展名回退。
                }
                if (mime == null) mime = name.toLowerCase(Locale.ROOT).endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
                JSObject result = new JSObject();
                result.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                result.put("name", name);
                result.put("mime", mime);
                result.put("size", bytes.length);
                resolveOnUi(call, result);
            } catch (Exception error) {
                rejectOnUi(call, "无法读取其他应用传入的文件：" + safeMessage(error));
            }
        });
    }

    private byte[] readAllBytes(Uri uri, long limit) throws IOException {
        InputStream input;
        if ("file".equalsIgnoreCase(uri.getScheme())) {
            String path = uri.getPath();
            if (path == null) throw new FileNotFoundException("无效文件路径");
            input = new FileInputStream(new File(path));
        } else {
            input = getContext().getContentResolver().openInputStream(uri);
            if (input == null) throw new FileNotFoundException("无法打开文件流");
        }
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[64 * 1024];
            long total = 0;
            int read;
            while ((read = stream.read(buffer)) != -1) {
                total += read;
                if (total > limit) {
                    throw new IOException("文件超过 80 MB，无法通过“用其他应用打开”载入，请改用应用内文件选择器");
                }
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private String queryDisplayName(Uri uri) {
        if (uri == null) return null;
        if ("content".equalsIgnoreCase(uri.getScheme())) {
            Cursor cursor = null;
            try {
                cursor = getContext().getContentResolver().query(
                    uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null
                );
                if (cursor != null && cursor.moveToFirst()) {
                    int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (index >= 0) return cursor.getString(index);
                }
            } catch (Exception ignored) {
                // 某些 Provider 不支持查询，回退到 URI 路径。
            } finally {
                if (cursor != null) cursor.close();
            }
        }
        return null;
    }

    // ---------------------------------------------------------------------
    // 原生 HTTP（GitHub 更新公开回退通道）
    // ---------------------------------------------------------------------

    @PluginMethod
    public void httpGet(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少请求地址");
            return;
        }
        final JSObject headers = call.getObject("headers");
        ioExecutor.execute(() -> {
            HttpURLConnection connection = null;
            try {
                URL target = new URL(url);
                String scheme = target.getProtocol().toLowerCase(Locale.ROOT);
                if (!"https".equals(scheme) && !"http".equals(scheme)) throw new IOException("仅支持 HTTP(S) 地址");
                connection = (HttpURLConnection) target.openConnection();
                connection.setRequestMethod("GET");
                connection.setInstanceFollowRedirects(true);
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(25000);
                connection.setRequestProperty("Accept-Encoding", "identity");
                connection.setRequestProperty("User-Agent", UA);
                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        String lower = key.toLowerCase(Locale.ROOT);
                        if (lower.equals("host") || lower.equals("content-length") || lower.equals("connection")) continue;
                        String value = headers.optString(key, "");
                        if (!value.isEmpty()) connection.setRequestProperty(key, value);
                    }
                }
                int status = connection.getResponseCode();
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String body = stream == null ? "" : readTextLimited(stream, MAX_TEXT_BYTES);
                JSObject result = new JSObject();
                result.put("status", status);
                result.put("body", body);
                result.put("url", connection.getURL().toString());
                String contentType = connection.getContentType();
                if (contentType != null) result.put("contentType", contentType);
                resolveOnUi(call, result);
            } catch (Exception error) {
                rejectOnUi(call, "网络请求失败：" + safeMessage(error));
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    private String readTextLimited(InputStream input, int limit) throws IOException {
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[32 * 1024];
            int total = 0;
            int read;
            while ((read = stream.read(buffer)) != -1) {
                if (total + read > limit) {
                    output.write(buffer, 0, Math.max(0, limit - total));
                    break;
                }
                output.write(buffer, 0, read);
                total += read;
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    // ---------------------------------------------------------------------
    // 保存到 Download/PDFStudio/ 与系统分享
    // ---------------------------------------------------------------------

    @PluginMethod
    public void saveToDownloads(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("legacyStorage") != PermissionState.GRANTED) {
            requestPermissionForAlias("legacyStorage", call, "legacyStoragePermissionCallback");
            return;
        }
        saveToDownloadsInternal(call);
    }

    @PermissionCallback
    private void legacyStoragePermissionCallback(PluginCall call) {
        if (getPermissionState("legacyStorage") == PermissionState.GRANTED) {
            saveToDownloadsInternal(call);
        } else {
            call.reject("需要存储权限才能保存到手机 Download/PDFStudio/");
        }
    }

    private void saveToDownloadsInternal(PluginCall call) {
        final String name;
        final String mime;
        final String data;
        try {
            name = validateFileName(call.getString("name"));
            mime = call.getString("mime", "application/octet-stream");
            data = call.getString("data");
            if (data == null) throw new IllegalArgumentException("缺少文件内容");
        } catch (Exception error) {
            call.reject(safeMessage(error));
            return;
        }
        ioExecutor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                JSObject result = new JSObject();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContext().getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PDFStudio");
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (item == null) throw new IOException("系统存储服务未返回保存位置");
                    try (OutputStream output = resolver.openOutputStream(item)) {
                        if (output == null) throw new IOException("无法打开输出文件");
                        output.write(bytes);
                        output.flush();
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(item, done, null, null);
                    String actual = queryDisplayName(item);
                    if (actual == null || actual.trim().isEmpty()) actual = name;
                    result.put("uri", item.toString());
                    result.put("displayName", actual);
                    result.put("path", Environment.DIRECTORY_DOWNLOADS + "/PDFStudio/" + actual);
                } else {
                    @SuppressWarnings("deprecation")
                    File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    File folder = new File(downloads, "PDFStudio");
                    if (!folder.exists() && !folder.mkdirs()) throw new IOException("无法创建 Download/PDFStudio/ 目录");
                    File target = uniqueFile(folder, name);
                    try (FileOutputStream output = new FileOutputStream(target)) {
                        output.write(bytes);
                    }
                    result.put("uri", Uri.fromFile(target).toString());
                    result.put("displayName", target.getName());
                    result.put("path", Environment.DIRECTORY_DOWNLOADS + "/PDFStudio/" + target.getName());
                }
                resolveOnUi(call, result);
            } catch (Exception error) {
                rejectOnUi(call, "保存失败：" + safeMessage(error));
            }
        });
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        final String name;
        final String mime;
        final String data;
        try {
            name = validateFileName(call.getString("name"));
            mime = call.getString("mime", "application/octet-stream");
            data = call.getString("data");
            if (data == null) throw new IllegalArgumentException("缺少文件内容");
        } catch (Exception error) {
            call.reject(safeMessage(error));
            return;
        }
        ioExecutor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                File folder = new File(getContext().getCacheDir(), "exports");
                if (!folder.exists() && !folder.mkdirs()) throw new IOException("无法创建分享缓存目录");
                File file = new File(folder, UUID.randomUUID().toString().substring(0, 8) + "-" + name);
                try (FileOutputStream output = new FileOutputStream(file)) {
                    output.write(bytes);
                }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(mime);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, "分享 " + name);
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Activity activity = getActivity();
                if (activity == null) throw new IOException("当前界面不可用");
                activity.runOnUiThread(() -> {
                    try {
                        activity.startActivity(chooser);
                        call.resolve();
                    } catch (ActivityNotFoundException notFound) {
                        call.reject("没有应用可以接收这个文件");
                    } catch (Exception error) {
                        call.reject("无法调起系统分享：" + safeMessage(error));
                    }
                });
            } catch (Exception error) {
                rejectOnUi(call, "分享失败：" + safeMessage(error));
            }
        });
    }

    // ---------------------------------------------------------------------
    // APK 更新下载与系统安装引导
    // ---------------------------------------------------------------------

    @PluginMethod
    public void installApk(PluginCall call) {
        final String url = call.getString("url");
        final String rawName = call.getString("name", "PDFStudio-update.apk");
        if (url == null || !url.toLowerCase(Locale.ROOT).startsWith("https://")) {
            call.reject("更新包下载地址必须使用 HTTPS");
            return;
        }
        final String name;
        try {
            name = validateFileName(rawName).toLowerCase(Locale.ROOT).endsWith(".apk") ? validateFileName(rawName) : validateFileName(rawName) + ".apk";
        } catch (Exception error) {
            call.reject(safeMessage(error));
            return;
        }
        ioExecutor.execute(() -> {
            try {
                File folder = new File(getContext().getCacheDir(), "updates");
                if (!folder.exists() && !folder.mkdirs()) throw new IOException("无法创建更新缓存目录");
                File target = new File(folder, name);
                downloadToFile(url, target);
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", target);
                Activity activity = getActivity();
                if (activity == null) throw new IOException("当前界面不可用");
                activity.runOnUiThread(() -> {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                            && !getContext().getPackageManager().canRequestPackageInstalls()) {
                            Intent settings = new Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getContext().getPackageName())
                            );
                            activity.startActivity(settings);
                            call.reject("请先允许本应用“安装未知应用”，返回后再点一次“检查更新”下载安装。");
                            return;
                        }
                        Intent install = new Intent(Intent.ACTION_VIEW);
                        install.setDataAndType(uri, "application/vnd.android.package-archive");
                        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                        activity.startActivity(install);
                        call.resolve();
                    } catch (Exception error) {
                        call.reject("无法启动系统安装器：" + safeMessage(error));
                    }
                });
            } catch (Exception error) {
                rejectOnUi(call, "下载更新 APK 失败：" + safeMessage(error));
            }
        });
    }

    private void downloadToFile(String urlString, File target) throws IOException {
        URL url = new URL(urlString);
        if (!"https".equalsIgnoreCase(url.getProtocol())) throw new IOException("仅允许 HTTPS 下载");
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setInstanceFollowRedirects(true);
            connection.setConnectTimeout(20000);
            connection.setReadTimeout(120000);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("User-Agent", UA);
            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) throw new IOException("下载服务器返回 HTTP " + status);
            long expected = connection.getContentLength();
            File partial = new File(target.getAbsolutePath() + ".part");
            if (partial.exists() && !partial.delete()) throw new IOException("无法清理旧的下载缓存");
            long total = 0;
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(partial)) {
                byte[] buffer = new byte[128 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                    total += read;
                }
                output.flush();
            }
            if (total <= 0) throw new IOException("下载的 APK 为空");
            if (expected > 0 && total != expected) throw new IOException("下载不完整，请重试");
            if (target.exists() && !target.delete()) throw new IOException("无法替换旧的更新包");
            if (!partial.renameTo(target)) {
                partial.delete();
                throw new IOException("无法保存更新包");
            }
        } finally {
            connection.disconnect();
        }
    }

    // ---------------------------------------------------------------------
    // 离线 OCR：Google ML Kit Text Recognition (Chinese)，模型内嵌 APK
    // ---------------------------------------------------------------------

    @PluginMethod
    public void recognizeText(PluginCall call) {
        final String data = call.getString("data");
        if (data == null || data.trim().isEmpty()) {
            call.reject("缺少 OCR 图片数据");
            return;
        }
        ocrExecutor.execute(() -> {
            File temp = null;
            TextRecognizer recognizer = null;
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                if (bytes.length == 0) throw new IOException("图片内容为空");
                File folder = new File(getContext().getCacheDir(), "ocr");
                if (!folder.exists() && !folder.mkdirs()) throw new IOException("无法创建 OCR 缓存目录");
                temp = File.createTempFile("page-", ".jpg", folder);
                try (FileOutputStream output = new FileOutputStream(temp)) {
                    output.write(bytes);
                }
                final File tempFile = temp;
                final TextRecognizer client = TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build());
                recognizer = client;
                InputImage image = InputImage.fromFilePath(getContext(), Uri.fromFile(tempFile));
                client.process(image)
                    .addOnSuccessListener(visionText -> {
                        JSObject result = new JSObject();
                        result.put("text", extractText(visionText));
                        call.resolve(result);
                    })
                    .addOnFailureListener(error -> call.reject("离线 OCR 识别失败：" + safeMessage(error)))
                    .addOnCompleteListener(task -> {
                        try {
                            client.close();
                        } catch (Exception ignored) {
                            // 忽略关闭异常。
                        }
                        // 保留文件到完成回调结束，随后清理临时 JPEG。
                        // noinspection ResultOfMethodCallIgnored
                        tempFile.delete();
                    });
            } catch (Exception error) {
                if (recognizer != null) {
                    try {
                        recognizer.close();
                    } catch (Exception ignored) {
                        // 忽略关闭异常。
                    }
                }
                if (temp != null) {
                    // noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject("离线 OCR 无法处理这张图片：" + safeMessage(error));
            }
        });
    }

    private String extractText(Text visionText) {
        // 默认 getText() 会按块与行换行；空文本统一返回空字符串。
        String text = visionText.getText();
        return text == null ? "" : text.trim();
    }

    // ---------------------------------------------------------------------
    // 打开外部 HTTPS 链接（GitHub 发布页）
    // ---------------------------------------------------------------------

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.toLowerCase(Locale.ROOT).startsWith("https://")) {
            call.reject("仅允许打开 HTTPS 链接");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            call.reject("无法打开浏览器：" + safeMessage(error));
        }
    }

    // ---------------------------------------------------------------------
    // 全屏沉浸阅读：隐藏 / 恢复系统状态栏与导航栏。下滑可临时呼出系统栏。
    // ---------------------------------------------------------------------

    @PluginMethod
    public void setImmersive(final PluginCall call) {
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("当前无法获取 Android 窗口");
            return;
        }
        final boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        activity.runOnUiThread(() -> {
            try {
                Window window = activity.getWindow();
                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, window.getDecorView());
                if (enabled) {
                    // 让 WebView 真正铺到状态栏 / 导航栏区域，再隐藏系统栏（而不是只隐藏图标留下黑边）。
                    WindowCompat.setDecorFitsSystemWindows(window, false);
                    controller.setSystemBarsBehavior(
                        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    );
                    controller.hide(WindowInsetsCompat.Type.systemBars());
                } else {
                    controller.show(WindowInsetsCompat.Type.systemBars());
                    // 恢复非全屏布局：WebView 重新位于系统栏之间，与 Capacitor StatusBar 的默认配置一致。
                    WindowCompat.setDecorFitsSystemWindows(window, true);
                }
                call.resolve();
            } catch (Exception error) {
                call.reject("切换全屏模式失败：" + safeMessage(error));
            }
        });
    }

    // ---------------------------------------------------------------------
    // 工具方法
    // ---------------------------------------------------------------------

    private String validateFileName(String raw) {
        if (raw == null) throw new IllegalArgumentException("文件名不能为空");
        String name = raw.trim();
        if (name.isEmpty() || name.equals(".") || name.equals("..") || name.contains("/") || name.contains("\\") || name.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("文件名不合法");
        }
        if (name.length() > 180) name = name.substring(0, 180);
        return name;
    }

    private File uniqueFile(File folder, String name) {
        File candidate = new File(folder, name);
        if (!candidate.exists()) return candidate;
        int dot = name.lastIndexOf('.');
        String stem = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int index = 1; index < 10_000; index += 1) {
            File next = new File(folder, stem + " (" + index + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(folder, stem + "-" + System.currentTimeMillis() + ext);
    }

    private void resolveOnUi(PluginCall call, JSObject result) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve(result);
            return;
        }
        activity.runOnUiThread(() -> call.resolve(result));
    }

    private void rejectOnUi(PluginCall call, String message) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject(message);
            return;
        }
        activity.runOnUiThread(() -> call.reject(message));
    }

    private String safeMessage(Throwable error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) message = error.getClass().getSimpleName();
        return message;
    }
}
