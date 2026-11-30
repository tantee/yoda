<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("eventUpdateCredentialYoda", event.getDetail("credential_type")!"unknown", event.date, event.ipAddress)}

${msg("yodaNotYou")}
</@layout.textLayout>
