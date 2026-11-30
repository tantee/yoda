<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventRemoveCredentialTitle")}</@layout.title>
<@layout.p>${msg("eventRemoveCredentialYoda", event.getDetail("credential_type")!"unknown", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
