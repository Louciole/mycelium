package dev.carbonlab.mycelium.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Shader;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.util.LruCache;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.RemoteInput;
import androidx.core.content.LocusIdCompat;
import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Builds the notifications shown for incoming pushes and for the user's own
 * inline replies. Centralised so the messaging service and the reply receiver
 * render conversations identically.
 *
 * Direct messages use {@link NotificationCompat.MessagingStyle} keyed by a
 * stable per-conversation id, so successive messages (and the user's replies)
 * stack into a single conversation thread instead of piling up.
 */
final class NotificationHelper {

    static final String GROUP_MESSAGES = "mycelium_messages";
    static final int COLOR = 0xFF6C63FF;

    private NotificationHelper() {
    }

    /**
     * Stable notification id per place so messages thread together. A DM and a
     * channel can share the same numeric id (different tables), so channels are
     * namespaced with the serverId to avoid collisions; and per account, so two
     * accounts of the device never share a thread (or a reply intent).
     */
    static int idFor(String convId, String serverId, String account) {
        if (convId == null) {
            return "misc".hashCode();
        }
        String key = (serverId != null) ? ("chan:" + serverId + ":" + convId) : ("conv:" + convId);
        if (account != null) {
            key = "acct:" + account + ":" + key;
        }
        return key.hashCode();
    }

    /** Post a notification for an incoming push message. */
    static void showIncoming(Context ctx, Map<String, String> data) {
        String type = data.get("type");
        String convId = data.get("convId");
        String serverId = data.get("serverId");
        String groupTitle = data.get("groupTitle");
        String title = orDefault(data.get("title"), "Mycelium");
        String body = orDefault(data.get("body"), "");

        boolean isMessage = "message".equals(type) && convId != null;
        String channelId = "call".equals(type) ? "calls" : "messages";
        ensureChannel(ctx, channelId);

        int notifId = idFor(convId, serverId, data.get("account"));
        NotificationCompat.Builder b = baseBuilder(ctx, channelId, data, notifId, isMessage);

        if (isMessage) {
            NotificationCompat.MessagingStyle style = existingStyle(ctx, notifId);
            if (style == null) {
                style = new NotificationCompat.MessagingStyle(self(ctx));
            }
            Person sender = buildSender(title, data.get("senderId"), convId, data.get("avatarUrl"));
            // A group conv / channel post is a group conversation titled with its name;
            // a 1:1 DM is just the sender (Discord-style: name, avatar, message).
            if (groupTitle != null) {
                style.setConversationTitle(groupTitle);
                style.setGroupConversation(true);
            }
            style.addMessage(body, System.currentTimeMillis(), sender);
            b.setStyle(style);
            // Android 11+ "conversation" notification: the big round face in place of
            // the app icon (which shrinks to a badge), and its place in the
            // Conversations section. Needs a long-lived shortcut for the place.
            IconCompat face = groupTitle == null ? sender.getIcon() : loadRoundIcon(data.get("iconUrl"));
            String label = groupTitle != null ? groupTitle : title;
            String shortcutId = shortcutFor(ctx, data, notifId, label, sender, face);
            if (shortcutId != null) {
                b.setShortcutId(shortcutId).setLocusId(new LocusIdCompat(shortcutId));
            }
        } else {
            b.setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body));
        }

        notify(ctx, notifId, b);
    }

    /** Drop a place's notification: read in the app, on another device, or "Mark as read". */
    static void cancel(Context ctx, String convId, String serverId, String account) {
        NotificationManagerCompat.from(ctx).cancel(idFor(convId, serverId, account));
    }

    /** Long-lived conversation shortcut for a place (required for conversation notifications). */
    private static String shortcutFor(Context ctx, Map<String, String> data, int notifId,
            String label, Person sender, IconCompat face) {
        String id = shortcutId(notifId);
        try {
            // Shortcuts name the account's contacts: another account's go first
            forgetOtherAccount(ctx, data.get("account"));
            ShortcutInfoCompat.Builder sb = new ShortcutInfoCompat.Builder(ctx, id)
                    .setShortLabel(label)
                    .setLongLived(true)
                    .setLocusId(new LocusIdCompat(id))
                    .setIntent(contentIntent(ctx, data));
            if (data.get("groupTitle") == null) {
                sb.setPerson(sender);
            }
            if (face != null) {
                sb.setIcon(face);
            } else {
                sb.setIcon(IconCompat.createWithResource(ctx, R.mipmap.ic_launcher));
            }
            ShortcutManagerCompat.pushDynamicShortcut(ctx, sb.build());
            prefs(ctx).edit().putString(PREF_ACCOUNT, data.get("account")).apply();
            return id;
        } catch (Exception e) {
            return null;   // rate-limited or refused: a plain messaging notification then
        }
    }

    private static final String PREF_ACCOUNT = "shortcuts_account";

    private static String shortcutId(int notifId) {
        return "place_" + Integer.toHexString(notifId);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences("mycelium_notifications", Context.MODE_PRIVATE);
    }

    /** A re-post of a place's notification stays a conversation one (its shortcut, if published). */
    private static void keepConversation(Context ctx, NotificationCompat.Builder b, int notifId) {
        String id = shortcutId(notifId);
        try {
            for (ShortcutInfoCompat si : ShortcutManagerCompat.getShortcuts(ctx, ShortcutManagerCompat.FLAG_MATCH_DYNAMIC)) {
                if (id.equals(si.getId())) {
                    b.setShortcutId(id).setLocusId(new LocusIdCompat(id));
                    return;
                }
            }
        } catch (Exception ignored) {
        }
    }

    /**
     * The conversation shortcuts and notifications belong to the account that got them.
     * When the app is on another one now (account switch), or on none (logout), they go:
     * long-pressing the app icon must not list the previous account's contacts.
     * `account`: the one the app is on (null: read it from the WebView's cookie).
     */
    static void forgetOtherAccount(Context ctx, String account) {
        String owner = prefs(ctx).getString(PREF_ACCOUNT, null);
        String active = account != null ? account : ReplySender.activeAccount();
        if (owner == null || owner.equals(active)) {
            return;
        }
        try {
            List<String> ids = new ArrayList<>();
            for (ShortcutInfoCompat si : ShortcutManagerCompat.getShortcuts(ctx,
                    ShortcutManagerCompat.FLAG_MATCH_DYNAMIC | ShortcutManagerCompat.FLAG_MATCH_CACHED)) {
                ids.add(si.getId());
            }
            ShortcutManagerCompat.removeLongLivedShortcuts(ctx, ids);
            ShortcutManagerCompat.removeAllDynamicShortcuts(ctx);
        } catch (Exception ignored) {
        }
        NotificationManagerCompat.from(ctx).cancelAll();
        prefs(ctx).edit().remove(PREF_ACCOUNT).apply();
    }

    /** Optimistically append the user's reply to the conversation thread. */
    static void appendOwnReply(Context ctx, Map<String, String> data, int notifId, String text) {
        ensureChannel(ctx, "messages");
        NotificationCompat.MessagingStyle style = existingStyle(ctx, notifId);
        if (style == null) {
            style = new NotificationCompat.MessagingStyle(self(ctx));
        }
        style.addMessage(text, System.currentTimeMillis(), (Person) null); // null sender = "you"

        NotificationCompat.Builder b = baseBuilder(ctx, "messages", data, notifId, true)
                .setStyle(style)
                .setOnlyAlertOnce(true); // our own reply shouldn't buzz again
        keepConversation(ctx, b, notifId);
        notify(ctx, notifId, b);
    }

    /** Re-show the conversation with a clear "not delivered" hint when the send failed. */
    static void markReplyFailed(Context ctx, Map<String, String> data, int notifId, String text) {
        ensureChannel(ctx, "messages");
        NotificationCompat.MessagingStyle style = existingStyle(ctx, notifId);
        if (style == null) {
            style = new NotificationCompat.MessagingStyle(self(ctx));
            style.addMessage(text, System.currentTimeMillis(), (Person) null);
        }
        NotificationCompat.Builder b = baseBuilder(ctx, "messages", data, notifId, true)
                .setStyle(style)
                .setOnlyAlertOnce(true)
                .setSubText(ctx.getString(R.string.notif_reply_failed));
        keepConversation(ctx, b, notifId);
        notify(ctx, notifId, b);
    }

    private static Person buildSender(String name, String senderId, String convId, String avatarUrl) {
        // Keyed by the sender (several people in a group thread), else by the place
        String key = senderId != null ? "user:" + senderId : "peer:" + convId;
        Person.Builder builder = new Person.Builder().setName(name).setKey(key);
        IconCompat icon = loadRoundIcon(avatarUrl);
        if (icon != null) builder.setIcon(icon);
        return builder.build();
    }

    private static final int AVATAR_PX = 192;
    private static final int AVATAR_MAX_BYTES = 4 * 1024 * 1024;
    /** Round avatars by URL (an avatar's URL changes with it): a busy thread fetches once. */
    private static final LruCache<String, Bitmap> AVATARS = new LruCache<>(48);

    /** An avatar as a round icon (null without one or when it can't be fetched). */
    private static IconCompat loadRoundIcon(String url) {
        if (url == null || url.isEmpty()) {
            return null;
        }
        Bitmap round = AVATARS.get(url);
        if (round == null) {
            round = fetchRound(url);
            if (round == null) {
                return null;
            }
            AVATARS.put(url, round);
        }
        return IconCompat.createWithBitmap(round);
    }

    /** Fetched with timeouts (onMessageReceived has seconds, not minutes), decoded small, cropped round. */
    private static Bitmap fetchRound(String url) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            byte[] bytes;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > AVATAR_MAX_BYTES) {
                        return null;
                    }
                }
                bytes = out.toByteArray();
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
            int sample = 1;
            while (Math.min(opts.outWidth, opts.outHeight) / (sample * 2) >= AVATAR_PX) {
                sample *= 2;
            }
            opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
            if (src == null) {
                return null;
            }
            int side = Math.min(src.getWidth(), src.getHeight());
            float scale = Math.min(1f, (float) AVATAR_PX / side);
            int size = Math.max(1, Math.round(side * scale));
            Bitmap out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
            BitmapShader shader = new BitmapShader(src, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
            android.graphics.Matrix m = new android.graphics.Matrix();
            m.setTranslate(-(src.getWidth() - side) / 2f, -(src.getHeight() - side) / 2f);
            m.postScale(scale, scale);
            shader.setLocalMatrix(m);
            paint.setShader(shader);
            new Canvas(out).drawCircle(size / 2f, size / 2f, size / 2f, paint);
            if (src != out) {
                src.recycle();
            }
            return out;
        } catch (Exception | OutOfMemoryError e) {
            return null;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    // ----------------------------------------------------------------- internals

    private static NotificationCompat.Builder baseBuilder(Context ctx, String channelId,
            Map<String, String> data, int notifId, boolean withReply) {
        int icon = ctx.getResources().getIdentifier("ic_stat_mycelium", "drawable", ctx.getPackageName());

        PendingIntent contentPI = PendingIntent.getActivity(
                ctx, notifId, contentIntent(ctx, data),
                PendingIntent.FLAG_UPDATE_CURRENT | flagImmutable());

        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channelId)
                .setSmallIcon(icon)
                .setColor(COLOR)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setGroup(GROUP_MESSAGES)
                .setContentIntent(contentPI)
                .setPriority(NotificationCompat.PRIORITY_HIGH);

        if (withReply && data.get("convId") != null) {
            Intent readIntent = new Intent(ctx, NotificationReplyReceiver.class)
                    .setAction(MyceliumMessagingService.ACTION_MARK_READ)
                    .putExtra(MyceliumMessagingService.EXTRA_CONV_ID, data.get("convId"))
                    .putExtra(MyceliumMessagingService.EXTRA_SERVER_ID, data.get("serverId"))
                    .putExtra(MyceliumMessagingService.EXTRA_NOTIF_ID, notifId)
                    .putExtra(MyceliumMessagingService.EXTRA_ACCOUNT, data.get("account"));
            PendingIntent readPI = PendingIntent.getBroadcast(
                    ctx, notifId, readIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | flagImmutable());
            b.addAction(new NotificationCompat.Action.Builder(icon, ctx.getString(R.string.notif_mark_read), readPI)
                    .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
                    .setShowsUserInterface(false)
                    .build());

            RemoteInput remoteInput = new RemoteInput.Builder(MyceliumMessagingService.REPLY_KEY)
                    .setLabel(ctx.getString(R.string.notif_reply))
                    .build();

            Intent replyIntent = new Intent(ctx, NotificationReplyReceiver.class)
                    .setAction(MyceliumMessagingService.ACTION_REPLY)
                    .putExtra(MyceliumMessagingService.EXTRA_CONV_ID, data.get("convId"))
                    .putExtra(MyceliumMessagingService.EXTRA_SERVER_ID, data.get("serverId"))
                    .putExtra(MyceliumMessagingService.EXTRA_NOTIF_ID, notifId)
                    .putExtra(MyceliumMessagingService.EXTRA_ACCOUNT, data.get("account"));

            PendingIntent replyPI = PendingIntent.getBroadcast(
                    ctx, notifId, replyIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | flagMutable());

            b.addAction(new NotificationCompat.Action.Builder(icon, ctx.getString(R.string.notif_reply), replyPI)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(true)
                    .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
                    .setShowsUserInterface(false)
                    .build());
        }
        return b;
    }

    private static Intent contentIntent(Context ctx, Map<String, String> data) {
        String convId = data.get("convId");
        String serverId = data.get("serverId");
        String channelType = data.get("channelType");
        String channelId = data.get("channelId");
        Uri uri = null;
        if (serverId != null && channelType != null && channelId != null) {
            // Channel post → the channel's route in the web app (<server>/<type>/<id>);
            // for a vocal channel, with its text chat open.
            uri = Uri.parse("mycelium://channel/" + serverId + "/" + channelType + "/" + channelId
                    + ("vocal".equals(channelType) ? "/chat" : ""));
        } else if (convId != null) {
            // Direct message → open the conversation.
            uri = Uri.parse("mycelium://conv/" + convId);
        }
        // The account it's for: the app ignores a tap meant for another account (capacitor-bridge.mjs)
        String account = data.get("account");
        if (uri != null && account != null) {
            uri = uri.buildUpon().appendQueryParameter("account", account).build();
        }
        Intent intent = (uri != null)
                ? new Intent(Intent.ACTION_VIEW, uri).setPackage(ctx.getPackageName())
                : new Intent(ctx, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return intent;
    }

    private static NotificationCompat.MessagingStyle existingStyle(Context ctx, int notifId) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return null;
        }
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) {
            return null;
        }
        for (StatusBarNotification sbn : nm.getActiveNotifications()) {
            if (sbn.getId() == notifId) {
                return NotificationCompat.MessagingStyle
                        .extractMessagingStyleFromNotification(sbn.getNotification());
            }
        }
        return null;
    }

    private static Person self(Context ctx) {
        return new Person.Builder().setName(ctx.getString(R.string.notif_you)).setKey("self").build();
    }

    private static void notify(Context ctx, int notifId, NotificationCompat.Builder b) {
        try {
            NotificationManagerCompat.from(ctx).notify(notifId, b.build());
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS not granted (Android 13+).
        }
    }

    private static void ensureChannel(Context ctx, String channelId) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(channelId) != null) {
            return;
        }
        boolean isCall = "calls".equals(channelId);
        NotificationChannel ch = new NotificationChannel(
                channelId,
                isCall ? "Calls" : "Messages",
                isCall ? NotificationManager.IMPORTANCE_HIGH : NotificationManager.IMPORTANCE_DEFAULT);
        nm.createNotificationChannel(ch);
    }

    private static String orDefault(String value, String fallback) {
        return value == null ? fallback : value;
    }

    private static int flagImmutable() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_IMMUTABLE : 0;
    }

    private static int flagMutable() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0;
    }
}
