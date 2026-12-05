package com.novelreader.app;

import android.app.Activity;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * 唯一的 Activity：起本地服务，然后整个界面交给 WebView 加载 http://127.0.0.1:端口/。
 * 手机自己不联电脑也能看、能改（服务只在本机）。
 */
public class MainActivity extends Activity {
    private BookStore store;
    private LocalServer server;
    private WebView webView;
    private int port = LocalServer.BASE_PORT;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        store = new BookStore(this);
        server = new LocalServer(this, store);

        WebView wv = new WebView(this);
        webView = wv;
        wv.setBackgroundColor(0xFF100D16);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        wv.setWebViewClient(new WebViewClient());
        wv.setWebChromeClient(new WebChromeClient());

        setContentView(wv);

        try {
            port = server.start();
            wv.loadUrl("http://127.0.0.1:" + port + "/");
        } catch (Exception e) {
            setContentView(buildErrorView(e));
        }
    }

    private View buildErrorView(Exception e) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(0xFF100D16);
        int pad = (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 24, getResources().getDisplayMetrics());
        box.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("本地服务启动失败");
        title.setTextColor(0xFFE8E3F2);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        box.addView(title, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView detail = new TextView(this);
        detail.setText("手机端口 8765 起不来（可能被别的程序占用）。\n\n" + e.getMessage()
                + "\n\n关掉占用端口的应用后重新打开阅读器即可。");
        detail.setTextColor(0xFF9C93B8);
        detail.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = pad / 2;
        box.addView(detail, lp);
        return box;
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView != null && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onDestroy() {
        if (server != null) server.stop();
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
