<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventUpdateTotpTitle")}</@layout.title>
<@layout.p>${msg("eventUpdateTotpYoda", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
