<#ftl output_format="plainText">
<#-- Yoda plain-text email layout: a header line, the message, a footer. -->
<#macro textLayout>
${msg("yodaEmailProduct")} · ${msg("yodaEmailProductSub")}
----------------------------------------

<#nested>

----------------------------------------
${msg("yodaEmailFooterText")}
</#macro>
