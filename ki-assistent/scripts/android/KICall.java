package de.ergoforyou.kiassistent;

import android.content.ComponentName;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.telecom.CallAudioState;
import android.telecom.PhoneAccount;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.util.Base64;
import android.util.Log;

/**
 * Gesprächsweg für Headset/Auto, ganz im Android-Teil der App:
 *  - Anruf: selbst verwalteter VoIP-Anruf (siehe KICallService) – hält die Bluetooth-Sprechverbindung stabil
 *  - Mikrofon: AudioRecord (Sprachkommunikation, 16 kHz) – geht in Häppchen an die Oberfläche (window.__kiPcm)
 *  - Stimme: AudioTrack (Sprachkommunikation) – derselbe Weg wie das Mikrofon, gleiche Lautstärke, kein Umschalten
 * Die Browser-Schicht (WebView) fasst in dieser Zeit weder Mikrofon noch Telefonie-Modus an.
 */
final class KICall {
    private KICall() {}

    private static final String TAG = "KI-Assistent";
    static final int RATE = 16000;

    static volatile boolean wanted;
    static volatile boolean active;
    static volatile String route = "";
    private static boolean registered;

    private static MainActivity act() {
        return MainActivity.current.get();
    }

    static boolean supported() {
        return Build.VERSION.SDK_INT >= 28;
    }

    private static PhoneAccountHandle handle(Context c) {
        return new PhoneAccountHandle(new ComponentName(c, KICallService.class), "ki-assistent");
    }

    private static TelecomManager tm(Context c) {
        return (TelecomManager) c.getSystemService(Context.TELECOM_SERVICE);
    }

    private static boolean register(Context c) {
        if (registered) return true;
        try {
            PhoneAccount pa = PhoneAccount.builder(handle(c), "KI-Assistent")
                .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
                .setSupportedUriSchemes(java.util.Collections.singletonList(PhoneAccount.SCHEME_SIP))
                .build();
            tm(c).registerPhoneAccount(pa);
            registered = true;
        } catch (Exception e) {
            Log.w(TAG, "Anruf-Konto anmelden", e);
        }
        return registered;
    }

    /** Gespräch als Anruf beginnen (nichts passiert, wenn schon einer läuft). true = angefordert bzw. läuft. */
    static boolean start(Context c) {
        if (!supported()) return false;
        wanted = true;
        if (active || KICallService.conn != null) return true;
        if (!register(c)) return false;
        try {
            TelecomManager t = tm(c);
            if (Build.VERSION.SDK_INT >= 28 && !t.isOutgoingCallPermitted(handle(c))) {
                Log.w(TAG, "Anruf gerade nicht erlaubt (läuft ein echtes Telefonat?)");
                return false;
            }
            Bundle extras = new Bundle();
            extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle(c));
            t.placeCall(Uri.fromParts(PhoneAccount.SCHEME_SIP, "ki-assistent", null), extras);
            Log.i(TAG, "Gespräch als Anruf angefordert");
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Gespräch als Anruf", e);
            return false;
        }
    }

    /** Gespräch beenden (die App legt auf). */
    static void end() {
        wanted = false;
        KICallService.Conn c = KICallService.conn;
        if (c != null) c.end(android.telecom.DisconnectCause.LOCAL, false);
        active = false;
    }

    /**
     * Mikrofon neu öffnen, wenn der Ton das Gerät wechselt (Anruf steht, Bluetooth übernimmt): ein schon laufendes
     * AudioRecord zieht nicht immer mit und nähme sonst weiter vom Handy auf oder bliebe stumm.
     */
    private static final android.os.Handler h = new android.os.Handler(android.os.Looper.getMainLooper());
    private static final Runnable remic = () -> {
        MainActivity a = act();
        if (!KICall.micOn || a == null) return;
        Log.i(TAG, "Mikrofon (Anruf) neu – Ton hat das Gerät gewechselt");
        micStop();
        micStart(a);
        a.runJs("window.__kiCall && window.__kiCall('mikrofon-neu')");
    };
    static void micFollowRoute() {
        h.removeCallbacks(remic);
        h.postDelayed(remic, 400);
    }

    static void onActive() {
        active = true;
        micFollowRoute();
        MainActivity a = act();
        if (a != null) {
            a.runJs("window.__kiCall && window.__kiCall('aktiv')");
            a.notifyAudio();
        }
        if (!wanted) end(); // inzwischen nicht mehr gewollt
    }

    static void onFailed() {
        active = false;
        MainActivity a = act();
        if (a != null) a.runJs("window.__kiCall && window.__kiCall('abgelehnt')");
    }

    static void onEnded(boolean byUser) {
        boolean was = active;
        active = false;
        route = "";
        micStop();
        playStop();
        MainActivity a = act();
        if (a != null && was) {
            a.runJs("window.__kiCall && window.__kiCall('" + (byUser ? "aufgelegt" : "beendet") + "')");
            a.notifyAudio();
        }
    }

    static void onRoute(int r) {
        route = r == CallAudioState.ROUTE_BLUETOOTH ? "bluetooth" : r == CallAudioState.ROUTE_WIRED_HEADSET ? "kabel"
            : r == CallAudioState.ROUTE_SPEAKER ? "lautsprecher" : "hoermuschel";
        Log.i(TAG, "Anruf-Ton über " + route);
        micFollowRoute();
        MainActivity a = act();
        if (a != null) a.runJs("window.__kiCall && window.__kiCall('weg:" + route + "')");
    }

    // ---------------------------------------------------------------- Mikrofon
    private static AudioRecord rec;
    private static Thread micThread;
    static volatile boolean micOn;

    /** Mikrofon öffnen (Sprachkommunikation – nimmt das Headset/Auto, sobald es Sprechgerät ist). */
    static synchronized boolean micStart(Context c) {
        if (micOn) return true;
        try {
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                rec.release();
                rec = null;
                return false;
            }
            rec.startRecording();
        } catch (Exception e) {
            Log.w(TAG, "Mikrofon (Anruf)", e);
            rec = null;
            return false;
        }
        micOn = true;
        final AudioRecord r = rec;
        micThread = new Thread(() -> {
            byte[] buf = new byte[RATE / 10 * 2]; // 100 ms
            while (micOn) {
                int n = r.read(buf, 0, buf.length);
                if (n <= 0) {
                    if (n < 0) break;
                    continue;
                }
                MainActivity a = act();
                if (a != null) a.runJs("window.__kiPcm && window.__kiPcm('" + Base64.encodeToString(buf, 0, n, Base64.NO_WRAP) + "')");
            }
        }, "KI-Mikrofon");
        micThread.start();
        Log.i(TAG, "Mikrofon (Anruf) offen");
        return true;
    }

    static synchronized void micStop() {
        micOn = false;
        AudioRecord r = rec;
        rec = null;
        if (r != null) {
            try {
                r.stop();
            } catch (Exception ignored) {}
            r.release();
            Log.i(TAG, "Mikrofon (Anruf) zu");
        }
    }

    // ---------------------------------------------------------------- Stimme
    private static AudioTrack track;
    private static int trackRate;
    private static volatile int playGen;
    private static final java.util.concurrent.ExecutorService playExec = java.util.concurrent.Executors.newSingleThreadExecutor();

    /** Ein Stück Sprache (16-Bit-PCM, mono) über den Gesprächsweg abspielen – der Reihe nach. */
    static void play(String b64, int rate) {
        final byte[] pcm = Base64.decode(b64, Base64.DEFAULT);
        final int gen = playGen;
        playExec.execute(() -> {
            if (gen != playGen) return;
            try {
                if (track == null || trackRate != rate) {
                    if (track != null) track.release();
                    int min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
                    track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                        .setAudioFormat(new AudioFormat.Builder().setSampleRate(rate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                        .setBufferSizeInBytes(Math.max(min, rate / 5)).setTransferMode(AudioTrack.MODE_STREAM).build();
                    trackRate = rate;
                }
                if (!held && track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) track.play();
                // in kleinen Stücken schreiben, damit Abbrechen (Dazwischenreden) sofort greift
                int step = rate / 10 * 2;
                for (int off = 0; off < pcm.length && gen == playGen; off += step) {
                    track.write(pcm, off, Math.min(step, pcm.length - off));
                }
            } catch (Exception e) {
                Log.w(TAG, "Stimme (Anruf)", e);
            }
        });
    }

    /** Kurz anhalten (pause=true) bzw. dort weiter, wo angehalten wurde. */
    private static volatile boolean held;
    static void playPause(boolean pause) {
        held = pause;
        AudioTrack t = track;
        if (t == null) return;
        try {
            if (pause) t.pause();
            else t.play();
        } catch (Exception ignored) {}
    }

    /** Sprechen sofort abbrechen (Dazwischenreden). */
    static void playStop() {
        playGen++;
        held = false;
        AudioTrack t = track;
        if (t == null) return;
        try {
            t.pause();
            t.flush();
        } catch (Exception ignored) {}
    }
}
