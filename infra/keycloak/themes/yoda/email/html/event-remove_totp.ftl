<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventRemoveTotpTitle")}</@layout.title>
<@layout.p>${msg("eventRemoveTotpYoda", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
