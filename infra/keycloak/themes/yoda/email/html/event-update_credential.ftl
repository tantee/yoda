<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventUpdateCredentialTitle")}</@layout.title>
<@layout.p>${msg("eventUpdateCredentialYoda", event.getDetail("credential_type")!"unknown", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
