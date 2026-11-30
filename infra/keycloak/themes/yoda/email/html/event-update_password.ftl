<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventUpdatePasswordTitle")}</@layout.title>
<@layout.p>${msg("eventUpdatePasswordYoda", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
