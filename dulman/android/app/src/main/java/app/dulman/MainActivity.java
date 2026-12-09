package app.dulman;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 둘만 안드로이드 앱.
 * 웹 앱(둘만 서버)을 WebView 로 띄우되, FLAG_SECURE 로 화면 캡처·화면 녹화·최근 앱 미리보기를 OS 수준에서 차단한다.
 * 암호화는 웹 앱과 똑같이 WebView 안의 JavaScript 가 처리한다.
 */
public class MainActivity extends Activity {

    private static final int REQ_FILE = 1;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private Object captureCallback; // Activity.ScreenCaptureCallback (API 34+)

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        // ★ 캡처 금지: 스크린샷·화면녹화·화면공유에 검은 화면만 찍힘
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // 암호화 키 저장(localStorage)
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setMediaPlaybackRequiresUserGesture(true);

        web.addJavascriptInterface(new Bridge(), "DulmanNative");

        final Uri home = Uri.parse(getString(R.string.server_url));
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (u.getHost() != null && u.getHost().equals(home.getHost())) return false;
                // 둘만 서버가 아닌 링크는 브라우저로 (앱 브릿지가 다른 사이트에 노출되지 않게)
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;

                List<String> types = new ArrayList<>();
                for (String t : params.getAcceptTypes()) {
                    for (String part : t.split(",")) if (!part.trim().isEmpty()) types.add(part.trim());
                }
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                if (!types.isEmpty()) i.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(i, null), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        if (state != null) web.restoreState(state);
        else web.loadUrl(home.toString());
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    result = new Uri[n];
                    for (int k = 0; k < n; k++) result[k] = data.getClipData().getItemAt(k).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    // ───── 안드로이드 14+: 캡처 시도를 감지하면 웹 앱에 알려 상대방에게 알림 ─────
    @Override
    protected void onStart() {
        super.onStart();
        if (Build.VERSION.SDK_INT >= 34) registerCapture();
    }

    @Override
    protected void onStop() {
        if (Build.VERSION.SDK_INT >= 34) unregisterCapture();
        super.onStop();
    }

    private void registerCapture() {
        Activity.ScreenCaptureCallback cb = () ->
                web.evaluateJavascript("window.onNativeCapture && window.onNativeCapture()", null);
        captureCallback = cb;
        registerScreenCaptureCallback(getMainExecutor(), cb);
    }

    private void unregisterCapture() {
        if (captureCallback != null) unregisterScreenCaptureCallback((Activity.ScreenCaptureCallback) captureCallback);
        captureCallback = null;
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // ───── 받은 파일을 다운로드 폴더(Download/Dulman)에 저장 ─────
    private final Map<Integer, OutputStream> saves = new HashMap<>();
    private final AtomicInteger seq = new AtomicInteger();

    class Bridge {
        @JavascriptInterface
        public int saveStart(String name, String mime) {
            try {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Dulman");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) return -1;
                OutputStream os = getContentResolver().openOutputStream(uri);
                if (os == null) return -1;
                int id = seq.incrementAndGet();
                synchronized (saves) { saves.put(id, os); }
                return id;
            } catch (Exception e) {
                return -1;
            }
        }

        @JavascriptInterface
        public boolean saveChunk(int id, String base64) {
            OutputStream os;
            synchronized (saves) { os = saves.get(id); }
            if (os == null) return false;
            try {
                os.write(Base64.decode(base64, Base64.DEFAULT));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public boolean saveEnd(int id) {
            OutputStream os;
            synchronized (saves) { os = saves.remove(id); }
            if (os == null) return false;
            try {
                os.close();
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }
}
