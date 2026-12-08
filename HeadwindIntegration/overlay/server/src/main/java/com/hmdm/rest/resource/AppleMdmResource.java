/*
 * Licensed under the Apache License, Version 2.0.
 */
package com.hmdm.rest.resource;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import net.glxn.qrgen.javase.QRCode;
import net.glxn.qrgen.core.image.ImageType;
import com.hmdm.persistence.domain.DeviceSearchRequest;
import com.hmdm.persistence.domain.User;
import com.hmdm.security.SecurityContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.ws.rs.Consumes;
import javax.ws.rs.DELETE;
import javax.ws.rs.GET;
import javax.ws.rs.HeaderParam;
import javax.ws.rs.POST;
import javax.ws.rs.PUT;
import javax.ws.rs.Path;
import javax.ws.rs.PathParam;
import javax.ws.rs.Produces;
import javax.ws.rs.core.MediaType;
import javax.ws.rs.core.Response;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;

@Path("/private/apple-mdm")
@Produces(MediaType.APPLICATION_JSON)
public class AppleMdmResource {
    private static final Logger LOG = LoggerFactory.getLogger(AppleMdmResource.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int LIMIT = 768 * 1024;
    private static final String UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    private static final Pattern DEVICE = Pattern.compile("devices/" + UUID);
    private static final Pattern COMPANY_MAIL_ROUTE = Pattern.compile("devices/" + UUID + "/company-mail");
    private static final Pattern WORK_EMAIL = Pattern.compile("[^\\s@]+@[^\\s@]+\\.[^\\s@]+",
            Pattern.UNICODE_CHARACTER_CLASS);
    private static final Pattern POST_ROUTE = Pattern.compile(
            "app-store/search|policies|policies/" + UUID + "/(retry|remove)|invites|byod/invites|ade/(devices|assign|unassign)|devices/" + UUID + "/(commands|messages|revoke|install-agent|reauthorize)");
    private static final Pattern PUT_ROUTE = Pattern.compile("policies/" + UUID + "|devices/" + UUID + "/(content|work-apps|software-update|work-mail)");
    private static final Pattern DELETE_ROUTE = Pattern.compile("devices/" + UUID + "/(software-update|messages/" + UUID + ")");

    // Keep Devices under the same tenant and role checks as the Apple console.
    List<JsonNode> enrolledDevices(DeviceSearchRequest request) {
        if (request.getGroupId() != null && request.getGroupId() > 0 ||
                request.getConfigurationId() != null && request.getConfigurationId() > 0 ||
                request.getAndroidVersion() != null || request.getLauncherVersion() != null ||
                request.getMdmMode() != null || request.getKioskMode() != null || request.getInstallationStatus() != null ||
                request.getEnrollmentDateFrom() != null || request.getEnrollmentDateTo() != null || request.isImeiChanged() ||
                request.getOnlineEarlierMillis() != null || request.getOnlineLaterMillis() != null ||
                request.getDateFromMillis() != 0 || request.getDateToMillis() != 0) {
            return Collections.emptyList();
        }
        Response result = forward("GET", "devices", null, "1", true, 2500);
        try {
            if (result.getStatus() == 401 || result.getStatus() == 403) return Collections.emptyList();
            if (result.getStatus() != 200) return null;
            JsonNode items = JSON.readTree((String) result.getEntity());
            if (!items.isArray()) return null;
            String search = request.getValue();
            if (search != null && !request.isFastSearch()) search = search.substring(1, search.length() - 1);
            String query = search == null ? "" : search.trim().toLowerCase(Locale.ROOT);
            List<JsonNode> enrolled = new ArrayList<>();
            for (JsonNode item : items) {
                String id = item.path("id").asText();
                if (!"enrolled".equals(item.path("phase").asText()) || !DEVICE.matcher("devices/" + id).matches()) continue;
                String label = item.path("label").asText().toLowerCase(Locale.ROOT);
                if (!query.isEmpty()) {
                    boolean matches = request.isFastSearch() ? id.equals(query) || label.equals(query) :
                            id.contains(query) || label.contains(query) || item.path("model").asText("").toLowerCase(Locale.ROOT).contains(query);
                    if (!matches) continue;
                }
                ObjectNode device = JSON.createObjectNode();
                for (String field : new String[]{"id", "label", "phase", "model", "osVersion", "lastCheckIn"}) {
                    if (item.has(field)) device.set(field, item.get(field));
                }
                enrolled.add(device);
            }
            if (request.getSortBy() != null) {
                String key;
                switch (request.getSortBy()) {
                    case NUMBER: case DESCRIPTION: key = "label"; break;
                    case LAST_UPDATE: case STATUS: key = "lastCheckIn"; break;
                    case MODEL: key = "model"; break;
                    default: return enrolled;
                }
                Comparator<JsonNode> order = Comparator.comparing(item -> item.path(key).asText(""), String.CASE_INSENSITIVE_ORDER);
                enrolled.sort("DESC".equals(request.getSortDir()) ? order.reversed() : order);
            }
            return enrolled;
        } catch (IOException e) {
            LOG.warn("Could not read Apple fleet inventory.", e);
            return null;
        }
    }

    @GET
    @Path("{route: .+}")
    public Response get(@PathParam("route") String route, @HeaderParam("X-Apple-MDM-Admin") String header) {
        return forward("GET", route, null, header,
                "policies".equals(route) || "devices".equals(route) || "ade".equals(route) || "byod".equals(route) || DEVICE.matcher(route).matches());
    }

    @POST
    @Path("{route: .+}")
    @Consumes(MediaType.APPLICATION_JSON)
    public Response post(@PathParam("route") String route, @HeaderParam("X-Apple-MDM-Admin") String header, InputStream input) {
        return forward("POST", route, input, header, POST_ROUTE.matcher(route).matches() || COMPANY_MAIL_ROUTE.matcher(route).matches());
    }

    @PUT
    @Path("{route: .+}")
    @Consumes(MediaType.APPLICATION_JSON)
    public Response put(@PathParam("route") String route, @HeaderParam("X-Apple-MDM-Admin") String header, InputStream input) {
        return forward("PUT", route, input, header, PUT_ROUTE.matcher(route).matches());
    }

    @DELETE
    @Path("{route: .+}")
    public Response delete(@PathParam("route") String route, @HeaderParam("X-Apple-MDM-Admin") String header) {
        return forward("DELETE", route, null, header, DELETE_ROUTE.matcher(route).matches());
    }

    private Response forward(String method, String route, InputStream input, String header, boolean knownRoute) {
        return forward(method, route, input, header, knownRoute, 20000);
    }

    private Response forward(String method, String route, InputStream input, String header, boolean knownRoute, int timeout) {
        SecurityContext context = SecurityContext.get();
        User user = context == null ? null : context.getCurrentUser().orElse(null);
        if (user == null) return error(401, "Sign in to manage Apple devices.");
        Integer customer = context.getCurrentCustomerId().orElse(null);
        if (!"1".equals(header) || customer == null || customer != user.getCustomerId() ||
                !context.hasPermission("edit_devices") || (!context.isSuperAdmin() && !user.isAllDevicesAvailable())) {
            return error(403, "This role does not have access to the Apple fleet.");
        }
        if (!knownRoute) return error(404, "Management route not found.");

        HttpsURLConnection connection = null;
        try {
            String file = System.getenv("APPLE_MDM_BACKENDS_FILE");
            if (file == null || file.isEmpty()) return error(503, "Apple management is not configured.");
            JsonNode backend = JSON.readTree(new File(file)).path(customer.toString());
            if (backend.isMissingNode()) return error(503, "Apple management is not configured for this customer.");
            URI origin = URI.create(backend.path("origin").asText());
            String token = backend.path("token").asText();
            if (!"https".equals(origin.getScheme()) || origin.getHost() == null || origin.getUserInfo() != null ||
                    origin.getQuery() != null || origin.getFragment() != null ||
                    !(origin.getPath().isEmpty() || "/".equals(origin.getPath())) ||
                    !token.matches("[A-Za-z0-9_-]{43,128}")) {
                return error(503, "The Apple management service configuration is invalid.");
            }
            byte[] request = input == null ? null : readLimited(input, LIMIT);
            if (request != null && request.length > LIMIT) return error(413, "The request is too large.");
            if ("POST".equals(method) && COMPANY_MAIL_ROUTE.matcher(route).matches()) {
                try {
                    request = companyMailRequest(request);
                } catch (IOException | IllegalArgumentException e) {
                    return error(400, "Enter a Microsoft 365 work email address.");
                }
                route = route.substring(0, route.lastIndexOf('/')) + "/commands";
            }
            connection = (HttpsURLConnection) origin.resolve("/api/admin/" + route).toURL().openConnection();
            connection.setConnectTimeout(Math.min(timeout, 5000));
            connection.setReadTimeout(route.startsWith("ade/") ? 50000 : timeout);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept", MediaType.APPLICATION_JSON);
            if (request != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", MediaType.APPLICATION_JSON);
                connection.setFixedLengthStreamingMode(request.length);
                try (OutputStream output = connection.getOutputStream()) { output.write(request); }
            }
            int status = connection.getResponseCode();
            if ((status >= 300 && status < 400) || status == 401 || status == 403) {
                return error(502, "The Apple management service returned an unexpected response.");
            }
            if (!"GET".equals(method)) {
                LOG.info("Apple MDM request {} {} by user {} in customer {} returned {}", method, route, user.getId(), customer, status);
            }
            Response.ResponseBuilder response = Response.status(status)
                    .header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
            if (status != 204) {
                try (InputStream source = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                    byte[] result = source == null ? new byte[0] : readLimited(source, 8 * LIMIT);
                    if (result.length == 0 || result.length > 8 * LIMIT) {
                        return error(502, "The Apple management service returned an invalid response.");
                    }
                    JsonNode resultJson = JSON.readTree(result);
                    if (resultJson == null) return error(502, "The Apple management service returned an invalid response.");
                    if (status == 201 && "invites".equals(route) && resultJson.isObject()) {
                        addEnrollmentCode((ObjectNode) resultJson);
                        response.entity(JSON.writeValueAsString(resultJson));
                    } else {
                        response.entity(new String(result, StandardCharsets.UTF_8));
                    }
                    response.type(MediaType.APPLICATION_JSON);
                }
            }
            return response.build();
        } catch (IOException | IllegalArgumentException e) {
            LOG.warn("Apple MDM request failed in customer {} ({})", customer, e.getClass().getSimpleName());
            return error(502, "The Apple management service is unavailable.");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    // Older Apple backends already accept an InstallProfile command on this route.
    private static byte[] companyMailRequest(byte[] request) throws IOException {
        JsonNode fields = request == null ? null : JSON.readTree(request);
        if (fields == null || !fields.isObject() || fields.size() != 1 || !fields.path("email").isTextual()) {
            throw new IllegalArgumentException("Expected an email field.");
        }
        String email = fields.get("email").textValue().trim();
        if (email.length() > 254 || !WORK_EMAIL.matcher(email).matches() || email.matches("(?s).*[\\x00-\\x1f\\uFFFE\\uFFFF].*")) {
            throw new IllegalArgumentException("Invalid email.");
        }
        String id = "com.velox.mdm.company-mail." + mailboxSuffix(email);
        String address = email.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
        String title = "Company Mail (" + address + ")";
        String profile = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>"
                + profileMetadata("Configuration", id, title)
                + "<key>PayloadContent</key><array><dict>"
                + profileMetadata("com.apple.eas.account", id + ".settings", title)
                + "<key>Host</key><string>outlook.office365.com</string>"
                + "<key>EmailAddress</key><string>" + address + "</string>"
                + "<key>UserName</key><string>" + address + "</string>"
                + "<key>SSL</key><true/><key>OAuth</key><true/>"
                + "<key>MailNumberOfPastDaysToSync</key><integer>7</integer><key>EnableMail</key><true/>"
                + "<key>EnableCalendars</key><false/><key>EnableContacts</key><false/>"
                + "<key>EnableNotes</key><false/><key>EnableReminders</key><false/>"
                + "</dict></array></dict></plist>";
        return JSON.writeValueAsBytes(JSON.createObjectNode().put("action", "installProfile").put("profile", profile));
    }

    private static String profileMetadata(String type, String id, String title) {
        return "<key>PayloadType</key><string>" + type + "</string>"
                + "<key>PayloadIdentifier</key><string>" + id + "</string>"
                + "<key>PayloadDisplayName</key><string>" + title + "</string>"
                + "<key>PayloadUUID</key><string>" + java.util.UUID.randomUUID().toString().toUpperCase(Locale.ROOT) + "</string>"
                + "<key>PayloadVersion</key><integer>1</integer>";
    }

    private static String mailboxSuffix(String email) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(email.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8));
            StringBuilder suffix = new StringBuilder(24);
            for (int i = 0; i < 12; i++) suffix.append(String.format(Locale.ROOT, "%02x", digest[i]));
            return suffix.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is unavailable.", e);
        }
    }

    private static void addEnrollmentCode(ObjectNode invite) {
        String link = invite.path("enrollmentURL").asText();
        if (link.isEmpty() || link.length() > 1024) return;
        try {
            ByteArrayOutputStream png = QRCode.from(link).withCharset("UTF-8").to(ImageType.PNG).withSize(236, 236).stream();
            invite.put("qrImage", "data:image/png;base64," + Base64.getEncoder().encodeToString(png.toByteArray()));
        } catch (RuntimeException e) {
            LOG.warn("Could not generate the Apple enrollment QR code. The enrollment link is still available.");
        }
    }

    private static byte[] readLimited(InputStream stream, int limit) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while (output.size() <= limit && (count = stream.read(buffer)) != -1) {
            output.write(buffer, 0, count);
        }
        return output.toByteArray();
    }

    private static Response error(int status, String message) {
        return Response.status(status).entity(Collections.singletonMap("error", message))
                .type(MediaType.APPLICATION_JSON).header("Cache-Control", "no-store").build();
    }
}
