package de.ergoforyou.kiassistent;

import android.os.Build;
import android.telecom.CallAudioState;
import android.telecom.Connection;
import android.telecom.ConnectionRequest;
import android.telecom.ConnectionService;
import android.telecom.DisconnectCause;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.util.Log;

/**
 * Gespräch mit Headset/Auto als „echtes“ Telefonat (selbst verwalteter Anruf): Android und das Auto sehen einen
 * normalen VoIP-Anruf – die Verbindung steht durchgehend, das Auto nutzt seine Echo-Unterdrückung, Auflegen am Lenkrad
 * beendet das Gespräch. Es wird nichts gewählt und nichts übers Telefonnetz verbunden.
 */
public class KICallService extends ConnectionService {
    static volatile Conn conn;

    @Override
    public Connection onCreateOutgoingConnection(PhoneAccountHandle handle, ConnectionRequest request) {
        Conn c = new Conn();
        if (Build.VERSION.SDK_INT >= 26) c.setConnectionProperties(Connection.PROPERTY_SELF_MANAGED);
        c.setAudioModeIsVoip(true);
        c.setConnectionCapabilities(Connection.CAPABILITY_MUTE);
        c.setAddress(request.getAddress(), TelecomManager.PRESENTATION_ALLOWED);
        c.setCallerDisplayName("KI-Assistent", TelecomManager.PRESENTATION_ALLOWED);
        c.setInitializing();
        c.setActive();
        conn = c;
        Log.i("KI-Assistent", "Gespräch als Anruf: aktiv");
        KICall.onActive();
        return c;
    }

    @Override
    public void onCreateOutgoingConnectionFailed(PhoneAccountHandle handle, ConnectionRequest request) {
        Log.w("KI-Assistent", "Gespräch als Anruf: von Android abgelehnt");
        conn = null;
        KICall.onFailed();
    }

    static class Conn extends Connection {
        /** Aufgelegt – am Auto, Headset oder in der Anrufanzeige. */
        @Override
        public void onDisconnect() {
            end(DisconnectCause.LOCAL, true);
        }

        @Override
        public void onAbort() {
            end(DisconnectCause.CANCELED, true);
        }

        @Override
        public void onCallAudioStateChanged(CallAudioState state) {
            if (state != null) KICall.onRoute(state.getRoute());
        }

        void end(int cause, boolean byUser) {
            try {
                setDisconnected(new DisconnectCause(cause));
                destroy();
            } catch (Exception e) {
                Log.w("KI-Assistent", "Anruf beenden", e);
            }
            if (conn == this) conn = null;
            KICall.onEnded(byUser);
        }
    }
}
